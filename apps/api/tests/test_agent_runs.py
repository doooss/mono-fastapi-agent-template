from collections.abc import Callable
from datetime import timedelta
from typing import Any, get_args

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import String, func, select, update

from agent_core import AgentSpec, Backend, BackendError, StopReason, ToolInput, tool
from agent_core.testing import ScriptedBackend, ScriptedTurn
from api.modules.agents.models import AgentRun, AgentRunEvent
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


def test_every_stop_reason_fits_the_run_column() -> None:
    # SQLite ignores VARCHAR lengths; Postgres rejects the run's final update instead.
    column = AgentRun.__table__.c.stop_reason.type
    assert isinstance(column, String)
    assert column.length is not None
    assert max(len(reason) for reason in get_args(StopReason)) <= column.length
