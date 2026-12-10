import pytest

from agent_core import (
    AgentEvent,
    AgentSpec,
    ApprovalRequested,
    BackendError,
    BackendResult,
    InMemorySessionStore,
    PermissionPolicy,
    Risk,
    RunCompleted,
    RunContext,
    RunFailed,
    Runner,
    SessionState,
    SubagentStarted,
    ToolCall,
    ToolInput,
    ToolResult,
    ToolSpec,
    Verdict,
    decide,
    pending_call_ids,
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


class NoPauseBackend(ScriptedBackend):
    supports_approval = False


async def test_without_pausing_calls_that_need_approval_are_refused() -> None:
    backend = NoPauseBackend(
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
    base: dict[str, object] = {
        "name": "helper",
        "tools": (read_notes, send_email),
        "permissions": PermissionPolicy(auto_allow=frozenset(Risk)),
    }
    return agent(**(base | overrides))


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


def pausing() -> ScriptedBackend:
    return ScriptedBackend(
        {
            "main_agent": [
                ScriptedTurn(
                    tool_calls=[("read_notes", {"text": "a"}), ("send_email", {"text": "b"})]
                ),
                ScriptedTurn(text="done"),
            ]
        }
    )


async def run(
    runner: Runner, prompt: str | None, spec: AgentSpec | None = None, **kwargs: object
) -> list[AgentEvent]:
    return [
        e
        async for e in runner.stream(
            spec=spec or agent(),
            prompt=prompt,
            backend="scripted",
            session_id="s",
            **kwargs,  # type: ignore[arg-type]
        )
    ]


async def test_a_call_that_needs_approval_stops_the_run_and_resumes_by_call_id() -> None:
    store = InMemorySessionStore()
    runner = Runner({"scripted": pausing()}, store)

    first = await run(runner, "hi")
    # The turn's allowed call still ran; the run stops instead of telling the model "no".
    assert calls == ["read_notes"]
    asked = [e for e in first if isinstance(e, ApprovalRequested)]
    assert [(e.name, e.permission) for e in asked] == [("send_email", "ask")]
    assert not any(isinstance(e, ToolResult) and e.name == "send_email" for e in first)
    assert isinstance(first[-1], RunCompleted)
    assert first[-1].stop_reason == "approval_required"
    assert pending_call_ids(await store.load_state("s")) == [asked[0].call_id]

    second = await run(runner, None, approvals={asked[0].call_id: True})
    assert calls == ["read_notes", "send_email"]
    assert [e.permission for e in second if isinstance(e, ToolCall)] == ["approved"]
    result = next(e for e in second if isinstance(e, ToolResult))
    assert (result.call_id, result.is_error) == (asked[0].call_id, False)
    assert isinstance(second[-1], RunCompleted)
    assert second[-1].stop_reason == "end_turn"
    assert pending_call_ids(await store.load_state("s")) == []


@pytest.mark.parametrize(
    ("prompt", "approvals"),
    [
        (None, {"call_main_agent_1_1": False}),
        (None, {}),  # unanswered = declined
        ("never mind", {}),  # a new message declines what is still waiting
    ],
)
async def test_declined_or_unanswered_calls_never_run(
    prompt: str | None, approvals: dict[str, bool]
) -> None:
    runner = Runner({"scripted": pausing()}, InMemorySessionStore())
    await run(runner, "hi")
    events = await run(runner, prompt, approvals=approvals)
    assert "send_email" not in calls
    # The waiting call is answered first, as declined. (A new prompt replays the script.)
    sends = [e for e in events if isinstance(e, ToolCall) and e.name == "send_email"]
    # A new prompt replays the script: its fresh call (same scripted id) asks again.
    assert [e.permission for e in sends] == ["deny", *(["ask"] if prompt else [])]


async def test_a_declined_call_never_runs_even_if_the_policy_now_allows_it() -> None:
    runner = Runner({"scripted": pausing()}, InMemorySessionStore())
    await run(runner, "hi")
    loosened = agent(permissions=PermissionPolicy(auto_allow=frozenset(Risk)))
    await run(runner, None, spec=loosened, approvals={"call_main_agent_1_1": False})
    assert calls == ["read_notes"]


async def test_a_deny_rule_still_wins_over_an_approval() -> None:
    runner = Runner({"scripted": pausing()}, InMemorySessionStore())
    await run(runner, "hi")
    await run(
        runner,
        None,
        approvals={"call_main_agent_1_1": True},
        permissions=PermissionPolicy(deny=frozenset({"send_email"})),
    )
    assert calls == ["read_notes"]


async def test_a_subagent_never_pauses_its_parents_run() -> None:
    parent = agent(tools=(), subagents=(helper(permissions=PermissionPolicy()),))
    events = await collect(parent, delegating(helper()))
    assert calls == []
    assert not any(isinstance(e, ApprovalRequested) for e in events)
    assert isinstance(events[-1], RunCompleted)
    assert events[-1].stop_reason == "end_turn"


async def test_resuming_with_nothing_waiting_fails_the_run() -> None:
    runner = Runner({"scripted": pausing()}, InMemorySessionStore())
    events = await run(runner, None)
    assert isinstance(events[-1], RunFailed)
    assert events[-1].code == "NOTHING_TO_RESUME"
    # An answer to a call the session does not wait on matches nothing, even with a prompt.
    await run(runner, "hi")
    stale = await run(runner, "again", approvals={"x": True})
    assert isinstance(stale[-1], RunFailed)
    assert stale[-1].code == "APPROVAL_MISMATCH"


class FailsAfterResume(ScriptedBackend):
    """Runs the approved calls, then the run fails before it can finish (upstream error,
    timeout, a closed tab)."""

    async def run(
        self, ctx: RunContext, prompt: str | None, state: SessionState | None
    ) -> BackendResult:
        if ctx.resume_calls:
            await ctx.resume_pending()
            raise BackendError("UPSTREAM_UNAVAILABLE", "down")
        return await super().run(ctx, prompt, state)


async def test_an_approved_call_runs_at_most_once_even_if_the_resume_fails() -> None:
    store = InMemorySessionStore()
    runner = Runner({"scripted": FailsAfterResume(pausing()._turns)}, store)
    await run(runner, "hi")
    call_id = pending_call_ids(await store.load_state("s"))[0]

    failed = await run(runner, None, approvals={call_id: True})
    assert isinstance(failed[-1], RunFailed)
    assert calls == ["read_notes", "send_email"]

    # The same answer again matches nothing: the call is no longer waiting.
    assert pending_call_ids(await store.load_state("s")) == []
    again = await run(runner, None, approvals={call_id: True})
    assert isinstance(again[-1], RunFailed)
    assert calls == ["read_notes", "send_email"]

    # The next message gets the call reported as interrupted, without running it again.
    after = await run(Runner({"scripted": pausing()}, store), "next")
    interrupted = next(e for e in after if isinstance(e, ToolResult) and e.call_id == call_id)
    assert interrupted.is_error
    assert calls.count("send_email") == 1
