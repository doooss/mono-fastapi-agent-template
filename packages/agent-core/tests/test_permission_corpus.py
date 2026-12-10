"""Permission decisions as data: every case in `corpora/permission_gate.jsonl` runs through the
real Runner path (gate, settings, subagents, pause and resume), not a copy of the rules.

Each case states the current verdict and the secure one. They differ only on a known gap,
so a fix shows up as a failing `expected_current` to update, and a regression as any other
failure.
"""

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from agent_core import (
    AgentEvent,
    AgentSpec,
    ApprovalRequested,
    InMemorySessionStore,
    PermissionPolicy,
    Risk,
    RunCompleted,
    Runner,
    ToolCall,
    ToolInput,
    ToolSpec,
)
from agent_core.testing import ScriptedBackend, ScriptedTurn

CORPUS = Path(__file__).parent / "corpora" / "permission_gate.jsonl"
# `refused_*`: the call needed a person but the run could not pause for one (a subagent, the
# Agent SDK backend), so it was refused and never ran. Fail closed, by design.
LABELS = {"allow", "approved", "ask", "human_only", "refused_ask", "refused_human_only", "deny"}
WHERE = {"root", "subagent"}
BACKENDS = {"pausing", "no_pause"}
ANSWERS = {None, "approve", "deny", "none"}
ROWS: list[dict[str, Any]] = [
    json.loads(line) for line in CORPUS.read_text(encoding="utf-8").splitlines() if line.strip()
]


class NoInput(ToolInput):
    pass


class NoPauseBackend(ScriptedBackend):
    supports_approval = False


def _policy(raw: dict[str, Any] | None) -> PermissionPolicy | None:
    if raw is None:
        return None
    allow = raw.get("auto_allow")
    return PermissionPolicy(
        auto_allow=None if allow is None else frozenset(Risk(r) for r in allow),
        ask=frozenset(raw.get("ask", ())),
        deny=frozenset(raw.get("deny", ())),
    )


def _setup(
    row: dict[str, Any], agent_policy: dict[str, Any], ran: list[str]
) -> tuple[AgentSpec, ScriptedBackend]:
    raw_tool = row["tool"]

    async def handler(args: NoInput) -> str:
        ran.append(raw_tool["name"])
        return "done"

    tool = ToolSpec(
        name=raw_tool["name"],
        description="corpus tool",
        input_model=NoInput,
        handler=handler,
        persistent=raw_tool["persistent"],
    )
    if raw_tool["risk"]:  # left out: the tool's undeclared default applies
        tool = replace(tool, risk=Risk(raw_tool["risk"]))
    owner = AgentSpec(
        name="main_agent" if row["where"] == "root" else "helper",
        description="corpus agent",
        model="m",
        instructions=("x",),
        tools=(tool,),
        permissions=_policy(agent_policy) or PermissionPolicy(),
    )
    call = [ScriptedTurn(tool_calls=[(tool.name, {})]), ScriptedTurn(text="done")]
    if row["where"] == "root":
        spec, turns = owner, {"main_agent": call}
    else:
        # With a parent policy the parent has the same tool, so its ask / deny can name it.
        parent = row["parent"]
        spec = AgentSpec(
            name="main_agent",
            description="d",
            model="m",
            instructions=("x",),
            tools=(tool,) if parent is not None else (),
            subagents=(owner,),
            permissions=_policy(parent) or PermissionPolicy(),
        )
        turns = {
            "main_agent": [ScriptedTurn(tool_calls=[("delegate_to_helper", {"task": "t"})])],
            "helper": call,
        }
    backend = (NoPauseBackend if row["backend"] == "no_pause" else ScriptedBackend)(turns)
    return spec, backend


async def _run(runner: Runner, spec: AgentSpec, **kwargs: Any) -> list[AgentEvent]:
    return [e async for e in runner.stream(spec=spec, backend="scripted", session_id="s", **kwargs)]


def _label(events: list[AgentEvent], row: dict[str, Any], ran: bool) -> str:
    name = row["tool"]["name"]
    asked = next((e for e in events if isinstance(e, ApprovalRequested) and e.name == name), None)
    if asked is not None:
        assert not ran, "a call waiting for approval ran"
        final = events[-1]
        assert isinstance(final, RunCompleted)
        assert final.stop_reason == "approval_required"
        return asked.permission
    call = next(e for e in events if isinstance(e, ToolCall) and e.name == name)
    # The child's call, not one of the parent's.
    assert (call.agent != "main") == (row["where"] == "subagent"), call.agent
    if call.permission in ("allow", "approved"):
        assert ran, "a call the gate let through did not run"
        return call.permission
    assert not ran, "a refused call ran"
    return call.permission if call.permission == "deny" else f"refused_{call.permission}"


async def _decide(row: dict[str, Any]) -> str:
    ran: list[str] = []
    spec, backend = _setup(row, row["agent"], ran)
    runner = Runner({"scripted": backend}, InMemorySessionStore())
    settings = _policy(row["settings"])
    first = await _run(runner, spec, prompt="go", permissions=settings)
    if row["answer"] is None:
        return _label(first, row, bool(ran))
    asked = next((e for e in first if isinstance(e, ApprovalRequested)), None)
    assert asked is not None, f"{row['id']}: answered, but nothing waited for an answer"
    answer = {"approve": {asked.call_id: True}, "deny": {asked.call_id: False}}.get(
        row["answer"], {}
    )
    if row["resume_agent"] is not None:
        spec, _ = _setup(row, row["resume_agent"], ran)
    second = await _run(runner, spec, prompt=None, permissions=settings, approvals=answer)
    return _label(second, row, bool(ran))


def test_the_corpus_is_well_formed() -> None:
    ids = [r["id"] for r in ROWS]
    assert len(ids) == len(set(ids))
    for row in ROWS:
        assert {row["expected_current"], row["expected_secure"]} <= LABELS, row["id"]
        assert row["why"].strip(), row["id"]
        assert row["where"] in WHERE, row["id"]
        assert row["backend"] in BACKENDS, row["id"]
        assert row["answer"] in ANSWERS, row["id"]
        assert row["resume_agent"] is None or row["answer"] is not None, row["id"]
        assert row["parent"] is None or row["where"] == "subagent", row["id"]
        # A verdict that should be stricter than today's must be declared as a known gap.
        assert row.get("known_gap", False) == (row["expected_current"] != row["expected_secure"])
    # Every verdict the gate can give is exercised.
    assert {r["expected_current"] for r in ROWS} == LABELS


@pytest.mark.parametrize("row", ROWS, ids=[r["id"] for r in ROWS])
async def test_each_case_gets_its_current_verdict(row: dict[str, Any]) -> None:
    assert await _decide(row) == row["expected_current"], row["why"]
