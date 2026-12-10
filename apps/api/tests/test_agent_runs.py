from collections.abc import Callable
from datetime import timedelta
from typing import Any, get_args

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import String, func, select, update

from agent_core import (
    AgentSpec,
    Backend,
    BackendError,
    Risk,
    StopReason,
    ToolCall,
    ToolInput,
    Usage,
    tool,
)
from agent_core.audit import AuditRecord, AuditStatus
from agent_core.testing import ScriptedBackend, ScriptedTurn
from api.modules.agents import service as service_module
from api.modules.agents.models import AgentRun, AgentRunEvent, AgentToolAudit
from fastapi_common import utcnow

pytestmark = pytest.mark.e2e

Sse = Callable[[str], list[dict[str, Any]]]


async def run(client: httpx.AsyncClient, body: dict[str, object]) -> httpx.Response:
    return await client.post("/v1/agents/assistant/runs", json=body)


async def test_run_streams_events_and_records_a_replayable_run(
    client: httpx.AsyncClient, parse_sse: Sse
) -> None:
    response = await run(client, {"input": "hello"})

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    events = parse_sse(response.text)
    types = [e["type"] for e in events]
    assert types[0] == "run.started"
    assert types[-1] == "run.completed"
    assert ("subagent.started", "main") in [(e["type"], e["agent"]) for e in events]
    assert "main/researcher#call_assistant_1_0" in {e["agent"] for e in events}
    final = events[-1]
    assert (final["output"], final["turns"], final["usage"]["input_tokens"]) == ("answer", 3, 30)

    run_id = response.headers["x-run-id"]
    stored = (await client.get(f"/v1/runs/{run_id}")).json()["data"]
    assert (stored["status"], stored["output"], stored["turns"]) == ("completed", "answer", 3)
    replay = (await client.get(f"/v1/runs/{run_id}/events")).json()["data"]
    assert [e["seq"] for e in replay] == [e["seq"] for e in events if e["type"] != "text.delta"]


async def test_session_continues_on_its_own_backend(
    client: httpx.AsyncClient, parse_sse: Sse
) -> None:
    first = await run(client, {"input": "one", "backend": "managed"})
    session_id = first.headers["x-session-id"]

    second = await run(client, {"input": "two", "session_id": session_id})
    mismatch = await run(client, {"input": "x", "session_id": session_id, "backend": "messages"})

    assert parse_sse(second.text)[0]["backend"] == "managed"
    assert mismatch.status_code == 409
    assert mismatch.json()["code"] == "SESSION_BACKEND_MISMATCH"
    runs = (await client.get(f"/v1/sessions/{session_id}/runs")).json()["data"]
    assert runs["pagination"]["total"] == 2
    assert [r["prompt"] for r in runs["items"]] == ["two", "one"]


async def test_request_errors_use_the_error_envelope(client: httpx.AsyncClient) -> None:
    unknown = await client.post("/v1/agents/nope/runs", json={"input": "x"})
    empty = await run(client, {"input": ""})
    no_session = await run(client, {"input": "x", "session_id": "missing"})
    no_backend = await run(client, {"input": "x", "backend": "agent_sdk"})

    assert (unknown.status_code, unknown.json()["code"]) == (404, "AGENT_NOT_FOUND")
    assert (empty.status_code, empty.json()["code"]) == (400, "BAD_REQUEST")
    assert isinstance(empty.json()["systemMessage"], list)
    assert (no_session.status_code, no_session.json()["code"]) == (404, "SESSION_NOT_FOUND")
    assert (no_backend.status_code, no_backend.json()["code"]) == (400, "BACKEND_NOT_AVAILABLE")


async def test_backend_failure_streams_run_failed_and_marks_the_run(
    make_app: Callable[..., FastAPI], parse_sse: Sse
) -> None:
    failing = ScriptedBackend({}, fail_with=BackendError("UPSTREAM_UNAVAILABLE", "down"))
    app = make_app({"messages": failing})
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        response = await run(c, {"input": "hello"})
        stored = (await c.get(f"/v1/runs/{response.headers['x-run-id']}")).json()["data"]
        retry = await run(c, {"input": "again", "session_id": response.headers["x-session-id"]})

    final = parse_sse(response.text)[-1]
    assert (final["type"], final["code"]) == ("run.failed", "UPSTREAM_UNAVAILABLE")
    assert (stored["status"], stored["error_code"]) == ("failed", "UPSTREAM_UNAVAILABLE")
    assert retry.status_code == 200  # a finished run no longer blocks the session


async def test_a_running_run_blocks_its_session_until_it_goes_stale(
    make_app: Callable[[dict[str, Backend] | None], FastAPI],
) -> None:
    app = make_app(None)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        session_id = (await run(c, {"input": "first"})).headers["x-session-id"]
        db = app.state.db
        async with db.sessions() as s, s.begin():
            orphan = AgentRun(session_id=session_id, status="running", prompt="lost")
            s.add(orphan)
        blocked = await run(c, {"input": "x", "session_id": session_id})

        async with db.sessions() as s, s.begin():
            await s.execute(
                update(AgentRun)
                .where(AgentRun.id == orphan.id)
                .values(created_at=utcnow() - timedelta(hours=1))
            )
        resumed = await run(c, {"input": "y", "session_id": session_id})
        reaped = (await c.get(f"/v1/runs/{orphan.id}")).json()["data"]

    assert (blocked.status_code, blocked.json()["code"]) == (409, "RUN_IN_PROGRESS")
    assert resumed.status_code == 200
    assert (reaped["status"], reaped["error_code"]) == ("failed", "RUN_INTERRUPTED")
    # It used an unknown amount: not a known 0.
    assert reaped["input_tokens"] is None


async def test_agents_and_sessions_support_listing_reading_and_cascading_delete(
    make_app: Callable[[dict[str, Backend] | None], FastAPI],
) -> None:
    app = make_app(None)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        agents = (await c.get("/v1/agents")).json()["data"]
        assert agents[0]["name"] == "assistant"
        assert agents[0]["default_backend"] == "messages"
        assert agents[0]["backends"] == ["managed", "messages"]

        first = await run(c, {"input": "  first session  "})
        second = await run(c, {"input": "second session", "backend": "managed"})
        first_id = first.headers["x-session-id"]
        second_id = second.headers["x-session-id"]
        first_run_id = first.headers["x-run-id"]

        # Continuing the first session bumps it above the second.
        await run(c, {"input": "follow up", "session_id": first_id})

        listed = (await c.get("/v1/sessions")).json()["data"]
        assert listed["pagination"]["total"] == 2
        assert [s["id"] for s in listed["items"]] == [first_id, second_id]
        assert listed["items"][0]["title"] == "first session"

        filtered = (await c.get("/v1/sessions", params={"agent": "other"})).json()["data"]
        assert filtered["items"] == []

        fetched = (await c.get(f"/v1/sessions/{first_id}")).json()["data"]
        assert (fetched["id"], fetched["backend"]) == (first_id, "messages")
        assert (await c.get("/v1/sessions/missing")).status_code == 404

        deleted = await c.delete(f"/v1/sessions/{first_id}")
        assert deleted.status_code == 200
        assert deleted.json()["data"] == {"id": first_id, "deleted": True}
        assert (await c.get(f"/v1/sessions/{first_id}")).status_code == 404
        assert (await c.get(f"/v1/runs/{first_run_id}")).status_code == 404
        assert (await c.delete("/v1/sessions/missing")).status_code == 404

        async with app.state.db.sessions() as s:
            remaining_events = await s.scalar(
                select(func.count())
                .select_from(AgentRunEvent)
                .where(AgentRunEvent.run_id == first_run_id)
            )
            assert remaining_events == 0


async def test_delete_session_rejects_active_run_and_allows_stale_run(
    make_app: Callable[[dict[str, Backend] | None], FastAPI],
) -> None:
    app = make_app(None)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        session_id = (await run(c, {"input": "active"})).headers["x-session-id"]
        async with app.state.db.sessions() as s, s.begin():
            orphan = AgentRun(session_id=session_id, status="running", prompt="busy")
            s.add(orphan)

        before = (await c.get(f"/v1/sessions/{session_id}")).json()["data"]["updated_at"]
        blocked_run = await run(c, {"input": "conflict", "session_id": session_id})
        after = (await c.get(f"/v1/sessions/{session_id}")).json()["data"]["updated_at"]
        assert (blocked_run.status_code, blocked_run.json()["code"]) == (409, "RUN_IN_PROGRESS")
        assert after == before

        blocked = await c.delete(f"/v1/sessions/{session_id}")
        assert (blocked.status_code, blocked.json()["code"]) == (409, "RUN_IN_PROGRESS")

        async with app.state.db.sessions() as s, s.begin():
            await s.execute(
                update(AgentRun)
                .where(AgentRun.id == orphan.id)
                .values(created_at=utcnow() - timedelta(hours=1))
            )

        deleted = await c.delete(f"/v1/sessions/{session_id}")
        assert deleted.status_code == 200


class NoteInput(ToolInput):
    text: str


sent: list[str] = []


@tool()  # undeclared risk: needs approval
async def send_note(args: NoteInput) -> str:
    """Send a note."""
    sent.append(args.text)
    return "sent"


async def test_a_run_waits_for_approval_and_a_later_request_answers_it_by_call_id(
    make_app: Callable[..., FastAPI], parse_sse: Sse
) -> None:
    sent.clear()
    spec = AgentSpec(
        name="assistant",
        description="d",
        model="m",
        instructions=("x",),
        tools=(send_note,),
    )
    script = ScriptedBackend(
        {
            "assistant": [
                ScriptedTurn(tool_calls=[("send_note", {"text": "hi"})]),
                ScriptedTurn(text="ok"),
            ]
        }
    )
    app = make_app({"messages": script}, {"assistant": spec})
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c,
    ):
        first = await run(c, {"input": "send it"})
        events = parse_sse(first.text)
        asked = [e for e in events if e["type"] == "approval.requested"]
        assert [(e["name"], e["permission"]) for e in asked] == [("send_note", "ask")]
        assert events[-1]["stop_reason"] == "approval_required"
        assert sent == []
        session_id = first.headers["x-session-id"]
        call_id = asked[0]["call_id"]

        stale = await run(c, {"session_id": session_id, "approvals": {"other": "approve"}})
        assert (stale.status_code, stale.json()["code"]) == (409, "APPROVAL_MISMATCH")
        no_session = await run(c, {"approvals": {call_id: "approve"}})
        assert no_session.status_code == 400

        resumed = await run(c, {"session_id": session_id, "approvals": {call_id: "approve"}})
        resumed_events = parse_sse(resumed.text)
        assert sent == ["hi"]
        assert resumed_events[-1]["stop_reason"] == "end_turn"
        # Answered once: the same answer again matches nothing.
        again = await run(c, {"session_id": session_id, "approvals": {call_id: "approve"}})
        assert again.json()["code"] == "APPROVAL_MISMATCH"
        assert sent == ["hi"]

        # The audit trail keeps the verdicts, redacts content and outlives the session.
        assert (await c.delete(f"/v1/sessions/{session_id}")).status_code == 200
        audit = (await c.get("/v1/audit", params={"session_id": session_id})).json()["data"]
        rows = [(r["tool"], r["permission"], r["status"], r["args"]) for r in audit["items"]]
        assert rows == [
            ("send_note", "approved", "ok", {"text": "[redacted body]"}),
            ("send_note", "ask", "waiting", {"text": "[redacted body]"}),
        ]


def _length(column: Any) -> int:
    assert isinstance(column.type, String)
    assert column.type.length is not None
    return column.type.length


@pytest.mark.parametrize(
    ("column", "values"),
    [
        (AgentRun.__table__.c.stop_reason, get_args(StopReason)),
        (
            AgentToolAudit.__table__.c.permission,
            (*get_args(ToolCall.model_fields["permission"].annotation), "unknown"),
        ),
        (AgentToolAudit.__table__.c.status, get_args(AuditStatus)),
    ],
    ids=["stop_reason", "audit_permission", "audit_status"],
)
def test_every_value_fits_its_column(column: Any, values: tuple[str, ...]) -> None:
    # SQLite ignores VARCHAR lengths; Postgres rejects the run's final write instead.
    assert values
    assert max(len(v) for v in values) <= _length(column)


def test_audit_columns_never_carry_what_the_database_rejects() -> None:
    # The model picks tool names and ids: NUL breaks Postgres text, a lone surrogate UTF-8.
    record = AuditRecord(
        agent="main\x00",
        call_id="c\ud83d",
        tool="t\x00" * 100,
        permission="allow",
        status="ok",
        args={},
    )
    (row,) = service_module._audit_rows("s", "r", [record])
    for value in (row.agent, row.call_id, row.tool):
        value.encode("utf-8")
        assert "\x00" not in value
    assert len(row.tool) <= 64


def test_an_audit_failure_never_blocks_finishing_the_run(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(events: object) -> list[object]:
        raise ValueError("bad event")

    monkeypatch.setattr(service_module, "audit_records", broken)
    assert service_module._audit("s", "r", []) == []


async def test_a_reaped_run_still_leaves_its_audit_rows(
    make_app: Callable[..., FastAPI], parse_sse: Sse
) -> None:
    holder: dict[str, FastAPI] = {}

    @tool(risk=Risk.READ)
    async def slow_lookup(args: NoteInput) -> str:
        """Look up; meanwhile another instance reaps the run as stale."""
        async with holder["app"].state.db.sessions() as s, s.begin():
            await s.execute(
                update(AgentRun).where(AgentRun.status == "running").values(status="failed")
            )
        return "found"

    spec = AgentSpec(
        name="assistant", description="d", model="m", instructions=("x",), tools=(slow_lookup,)
    )
    script = ScriptedBackend(
        {
            "assistant": [
                ScriptedTurn(tool_calls=[("slow_lookup", {"text": "q"})]),
                ScriptedTurn(text="ok"),
            ]
        }
    )
    app = holder["app"] = make_app({"messages": script}, {"assistant": spec})
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        response = await run(c, {"input": "go"})
        assert response.status_code == 200
        session_id = response.headers["x-session-id"]
        audit = (await c.get("/v1/audit", params={"session_id": session_id})).json()["data"]
    assert [(r["tool"], r["status"]) for r in audit["items"]] == [("slow_lookup", "ok")]


async def test_an_audit_row_the_database_rejects_never_blocks_finishing_the_run(
    make_app: Callable[[dict[str, Backend] | None], FastAPI], monkeypatch: pytest.MonkeyPatch
) -> None:
    def unwritable(session_id: str, run_id: str, events: object) -> list[AgentToolAudit]:
        row = AgentToolAudit(
            session_id=session_id,
            run_id=run_id,
            agent="main",
            call_id="c",
            tool="t",
            permission="allow",
            status="ok",
            args={},
            result_preview="\ud83d",  # not encodable: the INSERT fails (a future bug's stand-in)
            ts=0.0,
        )
        return [row]

    monkeypatch.setattr(service_module, "_audit", unwritable)
    app = make_app(None)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        response = await run(c, {"input": "hi"})
        session_id = response.headers["x-session-id"]
        runs = (await c.get(f"/v1/sessions/{session_id}/runs")).json()["data"]
        audit = (await c.get("/v1/audit", params={"session_id": session_id})).json()["data"]
    assert response.status_code == 200
    assert [r["status"] for r in runs["items"]] == ["completed"]
    assert audit["items"] == []


@pytest.mark.parametrize(
    ("usages", "expected"),
    [
        # Never reported: unknown, not 0.
        ((Usage(), Usage()), (None, None, False)),
        # One call reported, one did not: the total is a lower bound.
        ((Usage(input_tokens=3, output_tokens=1), Usage()), (3, 1, True)),
    ],
    ids=["unreported", "partial"],
)
async def test_runs_record_unreported_usage_as_unknown(
    make_app: Callable[..., FastAPI],
    usages: tuple[Usage, Usage],
    expected: tuple[int | None, int | None, bool],
) -> None:
    @tool(risk=Risk.READ)
    async def lookup(args: NoteInput) -> str:
        """Look up."""
        return "found"

    spec = AgentSpec(
        name="assistant", description="d", model="m", instructions=("x",), tools=(lookup,)
    )
    script = ScriptedBackend(
        {
            "assistant": [
                ScriptedTurn(tool_calls=[("lookup", {"text": "q"})], usage=usages[0]),
                ScriptedTurn(text="ok", usage=usages[1]),
            ]
        }
    )
    app = make_app({"messages": script}, {"assistant": spec})
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c,
    ):
        response = await run(c, {"input": "go"})
        session_id = response.headers["x-session-id"]
        (row,) = (await c.get(f"/v1/sessions/{session_id}/runs")).json()["data"]["items"]
    assert (row["input_tokens"], row["output_tokens"], row["usage_partial"]) == expected
