import pytest

from agent_core import (
    AgentEvent,
    AgentSpec,
    InMemorySessionStore,
    PermissionPolicy,
    Risk,
    RunContext,
    Runner,
    SubagentStarted,
    ToolCall,
    ToolInput,
    ToolResult,
    ToolSpec,
    Verdict,
    decide,
    tool,
)
from agent_core.testing import ScriptedBackend, ScriptedTurn

calls: list[str] = []


class NoteInput(ToolInput):
    text: str


@tool(risk=Risk.READ)
async def read_notes(args: NoteInput) -> str:
    """Read notes."""
    calls.append("read_notes")
    return "notes"


@tool()
async def send_email(args: NoteInput) -> str:
    """Send an email (no risk declared)."""
    calls.append("send_email")
    return "sent"


@tool(risk=Risk.READ, persistent=True)
async def share_link(args: NoteInput) -> str:
    """Create a public link."""
    calls.append("share_link")
    return "https://example.test/s/1"


@pytest.fixture(autouse=True)
def reset_calls() -> None:
    calls.clear()


@pytest.mark.parametrize(
    ("policy", "tool_spec", "verdict"),
    [
        (PermissionPolicy(), read_notes, Verdict.ALLOW),
        (PermissionPolicy(), send_email, Verdict.ASK),
        (PermissionPolicy(auto_allow=frozenset(Risk)), send_email, Verdict.ALLOW),
        (PermissionPolicy(ask=frozenset({"read_notes"})), read_notes, Verdict.ASK),
        # A lasting grant needs a person even when its risk is allowed or merely asked.
        (PermissionPolicy(auto_allow=frozenset(Risk)), share_link, Verdict.HUMAN_ONLY),
        (PermissionPolicy(ask=frozenset({"share_link"})), share_link, Verdict.HUMAN_ONLY),
        # Deny beats every other rule.
        (PermissionPolicy(deny=frozenset({"share_link"})), share_link, Verdict.DENY),
    ],
)
def test_decide_orders_deny_then_lasting_grants_then_policy(
    policy: PermissionPolicy, tool_spec: ToolSpec, verdict: Verdict
) -> None:
    assert decide(tool_spec, policy).verdict is verdict


def test_settings_only_tighten_and_leave_unset_fields_alone() -> None:
    agent_policy = PermissionPolicy(
        auto_allow=frozenset({Risk.READ, Risk.EGRESS}), ask=frozenset({"a"})
    )
    # Settings that only deny a tool keep the risks the agent allows.
    deny_only = agent_policy.tightened(PermissionPolicy(deny=frozenset({"b"})))
    assert deny_only.allowed == {Risk.READ, Risk.EGRESS}
    assert deny_only.ask == {"a"}
    assert deny_only.deny == {"b"}
    # Settings cannot allow more than the agent does.
    assert agent_policy.tightened(PermissionPolicy(auto_allow=frozenset(Risk))).allowed == {
        Risk.READ,
        Risk.EGRESS,
    }
    # An agent without auto_allow reads only.
    assert PermissionPolicy().tightened(PermissionPolicy()).allowed == {Risk.READ}
    assert agent_policy.tightened(None) is agent_policy


def test_policies_must_name_the_agents_own_tools() -> None:
    with pytest.raises(ValueError, match="unknown tools"):
        agent(permissions=PermissionPolicy(deny=frozenset({"send_emial"})))


def agent(**overrides: object) -> AgentSpec:
    base: dict[str, object] = {
        "name": "main_agent",
        "description": "test",
        "model": "m",
        "instructions": ("x",),
        "tools": (read_notes, send_email, share_link),
    }
    return AgentSpec(**(base | overrides))  # type: ignore[arg-type]


async def collect(spec: AgentSpec, backend: ScriptedBackend, **kwargs: object) -> list[AgentEvent]:
    runner = Runner({"scripted": backend}, InMemorySessionStore())
    return [
        e
        async for e in runner.stream(
            spec=spec,
            prompt="hi",
            backend="scripted",
            session_id="s",
            **kwargs,  # type: ignore[arg-type]
        )
    ]


async def test_calls_that_need_approval_do_not_run_and_the_model_is_told() -> None:
    backend = ScriptedBackend(
        {
            "main_agent": [
                ScriptedTurn(
                    tool_calls=[
                        ("read_notes", {"text": "a"}),
                        ("send_email", {"text": "b"}),
                        ("share_link", {"text": "c"}),
                    ]
                ),
                ScriptedTurn(text="done"),
            ]
        }
    )
    events = await collect(agent(), backend)

    assert calls == ["read_notes"]
    assert [(e.name, e.permission) for e in events if isinstance(e, ToolCall)] == [
        ("read_notes", "allow"),
        ("send_email", "ask"),
        ("share_link", "human_only"),
    ]
    assert [e.is_error for e in events if isinstance(e, ToolResult)] == [False, True, True]
    assert events[-1].type == "run.completed"


def helper(**overrides: object) -> AgentSpec:
    return agent(
        name="helper",
        tools=(read_notes, send_email),
        permissions=PermissionPolicy(auto_allow=frozenset(Risk)),
        **overrides,
    )


def delegating(child: AgentSpec) -> ScriptedBackend:
    return ScriptedBackend(
        {
            "main_agent": [ScriptedTurn(tool_calls=[("delegate_to_helper", {"task": "t"})])],
            child.name: [ScriptedTurn(tool_calls=[("send_email", {"text": "b"})])],
        }
    )


async def test_a_subagent_keeps_its_own_risks_but_obeys_the_settings() -> None:
    parent = agent(tools=(), subagents=(helper(),))  # the parent itself only reads
    await collect(parent, delegating(helper()))
    assert calls == ["send_email"]

    calls.clear()
    events = await collect(
        parent,
        delegating(helper()),
        permissions=PermissionPolicy(deny=frozenset({"send_email"})),
    )
    assert calls == []
    assert [e.permission for e in events if isinstance(e, ToolCall)] == ["deny"]


async def test_a_refused_delegation_starts_no_subagent() -> None:
    parent = agent(tools=(), subagents=(helper(),))
    events = await collect(
        parent,
        delegating(helper()),
        permissions=PermissionPolicy(deny=frozenset({"delegate_to_helper"})),
    )
    assert calls == []
    assert not any(isinstance(e, SubagentStarted) for e in events)
    assert [(e.name, e.permission) for e in events if isinstance(e, ToolCall)] == [
        ("delegate_to_helper", "deny")
    ]


def test_denied_tools_are_not_offered_to_the_model() -> None:
    async def sink(event: AgentEvent) -> None:
        return None

    ctx = RunContext(
        run_id="r",
        spec=agent(),
        backend=ScriptedBackend({}),
        sink=sink,
        policy=PermissionPolicy(deny=frozenset({"send_email"})),
    )
    assert [t.name for t in ctx.offered_tools] == ["read_notes", "share_link"]
