"""Native stream -> AgentEvent translation. Inputs use the real SDK types / raw event shapes."""

import asyncio
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from anthropic.types.beta import BetaMessage
from claude_agent_sdk import ResultMessage

from agent_core import (
    AgentSpec,
    BackendError,
    ContextCompacted,
    ContextEdited,
    InMemorySessionStore,
    RunFailed,
    Runner,
    TextDelta,
    TurnCompleted,
    TurnStarted,
)
from agent_core.backends.agent_sdk import (
    AgentSdkBackend,
    CallIds,
    StreamTranslator,
    result_stop_reason,
)
from agent_core.backends.managed import ManagedTranslator, opening_events
from agent_core.backends.messages import answer_resumed, append_user, context_events
from agent_core.runtime import PendingCall, ToolOutcome


def test_sdk_stream_events_become_one_turn_with_merged_usage() -> None:
    t = StreamTranslator("m")
    raw: list[dict[str, Any]] = [
        {
            "type": "message_start",
            "message": {"usage": {"input_tokens": 12, "cache_read_input_tokens": 100}},
        },
        {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hel"}},
        {"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": "{"}},
        {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "lo"}},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 9, "input_tokens": 0, "cache_creation_input_tokens": 0},
        },
        {"type": "message_stop"},
    ]
    events = [e for r in raw for e in t.on_event(r)]

    assert [type(e) for e in events] == [TurnStarted, TextDelta, TextDelta, TurnCompleted]
    end = events[-1]
    assert isinstance(end, TurnCompleted)
    assert (end.stop_reason, end.usage.input_tokens, end.usage.cache_read_tokens) == (
        "tool_use",
        12,
        100,
    )
    assert end.usage.output_tokens == 9
    # Reported as 0 is 0; a later 0 does not wipe a known count.
    assert end.usage.cache_write_tokens == 0
    assert not t.turn_open


def test_sdk_cut_off_response_has_unknown_output_tokens() -> None:
    # A cut stream ends with message_stop and no message_delta: message_start's output count
    # is a placeholder, not what the response used.
    t = StreamTranslator("m")
    raw: list[dict[str, Any]] = [
        {"type": "message_start", "message": {"usage": {"input_tokens": 5, "output_tokens": 1}}},
        {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hel"}},
        {"type": "message_stop"},
    ]
    end = [e for r in raw for e in t.on_event(r)][-1]
    assert isinstance(end, TurnCompleted)
    assert (end.stop_reason, end.usage.input_tokens, end.usage.output_tokens) == (None, 5, None)


def test_sdk_cut_off_turn_after_a_full_one_has_unknown_output_tokens() -> None:
    t = StreamTranslator("m")
    raw: list[dict[str, Any]] = [
        {"type": "message_start", "message": {"usage": {"input_tokens": 5, "output_tokens": 1}}},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 7},
        },
        {"type": "message_stop"},
        {"type": "message_start", "message": {"usage": {"input_tokens": 9, "output_tokens": 1}}},
        {"type": "message_stop"},
    ]
    ends = [e for r in raw for e in t.on_event(r) if isinstance(e, TurnCompleted)]
    assert [e.usage.output_tokens for e in ends] == [7, None]


def test_sdk_usage_never_sent_stays_unknown() -> None:
    t = StreamTranslator("m")
    raw: list[dict[str, Any]] = [
        {"type": "message_start", "message": {}},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}},
        {"type": "message_stop"},
    ]
    end = [e for r in raw for e in t.on_event(r)][-1]
    assert isinstance(end, TurnCompleted)
    assert end.usage.input_tokens is None
    assert end.usage.output_tokens is None
    assert end.usage.context_tokens is None


def test_managed_turn_end_waits_for_late_text_and_takes_the_tool_use_reason() -> None:
    t = ManagedTranslator("m")
    usage = SimpleNamespace(
        input_tokens=5, output_tokens=2, cache_read_input_tokens=1, cache_creation_input_tokens=0
    )
    stream = [
        SimpleNamespace(type="session.status_idle", stop_reason=SimpleNamespace(type="end_turn")),
        SimpleNamespace(type="session.status_running"),
        SimpleNamespace(type="span.model_request_start"),
        SimpleNamespace(type="span.model_request_end", model_usage=usage),
        SimpleNamespace(type="agent.message", content=[SimpleNamespace(type="text", text="late")]),
        SimpleNamespace(type="agent.custom_tool_use"),
        SimpleNamespace(type="agent.thread_context_compacted"),
    ]
    events = [e for ev in stream for e in t.on_event(ev)]

    # The idle replayed before this run started is ignored.
    assert [type(e) for e in events] == [TurnStarted, TextDelta, TurnCompleted, ContextCompacted]
    end = events[2]
    assert isinstance(end, TurnCompleted)
    assert (end.stop_reason, end.usage.context_tokens) == ("tool_use", 6)


def test_messages_context_events_from_compaction_and_applied_edits() -> None:
    message = BetaMessage.model_validate(
        {
            "id": "m",
            "type": "message",
            "role": "assistant",
            "model": "m",
            "content": [
                {"type": "compaction", "content": "summary"},
                {"type": "text", "text": "hi"},
            ],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
            "context_management": {
                "applied_edits": [
                    {
                        "type": "clear_tool_uses_20250919",
                        "cleared_tool_uses": 4,
                        "cleared_input_tokens": 900,
                    }
                ]
            },
        }
    )
    events = context_events(message)

    assert isinstance(events[0], ContextCompacted)
    assert isinstance(events[1], ContextEdited)
    assert (events[1].cleared_tool_uses, events[1].cleared_input_tokens) == (4, 900)


def test_new_prompt_merges_into_trailing_tool_results() -> None:
    history: list[dict[str, Any]] = [
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "t", "name": "x", "input": {}}],
        },
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "r"}]},
    ]
    append_user(history, [{"type": "text", "text": "next"}])

    assert len(history) == 2
    assert [b["type"] for b in history[-1]["content"]] == ["tool_result", "text"]


async def test_call_ids_match_handler_args_to_stream_ids_in_either_order() -> None:
    ids = CallIds()
    waiting = asyncio.create_task(ids.claim("search", {"b": 1, "a": "x"}))
    await asyncio.sleep(0)
    await ids.offer("search", {"a": "x", "b": 1}, "toolu_1")
    await ids.offer("search", {"a": "y"}, "toolu_2")

    assert await waiting == "toolu_1"
    assert await ids.claim("search", {"a": "y"}) == "toolu_2"


def _result(**overrides: Any) -> ResultMessage:
    base: dict[str, Any] = {
        "subtype": "success",
        "duration_ms": 1,
        "duration_api_ms": 1,
        "is_error": False,
        "num_turns": 1,
        "session_id": "s",
    }
    return ResultMessage(**(base | overrides))


def test_sdk_api_failures_reported_as_success_fail_the_run() -> None:
    assert result_stop_reason(_result()) == "end_turn"
    assert result_stop_reason(_result(subtype="error_max_turns", is_error=True)) == "max_turns"
    for status, code in [
        (429, "UPSTREAM_RATE_LIMITED"),
        (529, "UPSTREAM_UNAVAILABLE"),
        (401, "UPSTREAM_ERROR"),
    ]:
        with pytest.raises(BackendError) as failed:
            result_stop_reason(_result(is_error=True, api_error_status=status))
        assert failed.value.code == code


async def test_sdk_session_without_a_local_transcript_fails_before_starting_the_cli(
    tmp_path: Path,
) -> None:
    backend = AgentSdkBackend(api_key=None, workdir=tmp_path)
    store = InMemorySessionStore()
    await store.save_state("s", {"sdk_session_id": str(uuid.uuid4())})
    runner = Runner({"agent_sdk": backend}, store)
    agent = AgentSpec(name="a", description="d", model="m", instructions=("x",))

    events = [
        e async for e in runner.stream(spec=agent, prompt="p", backend="agent_sdk", session_id="s")
    ]

    assert isinstance(events[-1], RunFailed)
    assert events[-1].code == "SESSION_STATE_LOST"


def _tool_uses(*ids: str) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": [{"type": "tool_use", "id": i, "name": "t", "input": {}} for i in ids],
    }


def _answered(*ids: str) -> list[tuple[PendingCall, ToolOutcome]]:
    return [(PendingCall(call_id=i, name="t", input={}), ToolOutcome(i, False)) for i in ids]


def test_resumed_results_answer_every_tool_use_once_in_one_user_message() -> None:
    # One call ran before the pause, one waited: both results end up in the same user message.
    partial = [
        _tool_uses("a", "b"),
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "a"}]},
    ]
    answer_resumed(partial, _answered("b"))
    append_user(partial, [{"type": "text", "text": "next"}])
    assert [b.get("tool_use_id", b["type"]) for b in partial[-1]["content"]] == ["a", "b", "text"]

    # Every call waited: the results open a new user message.
    waited = [_tool_uses("a")]
    answer_resumed(waited, _answered("a"))
    assert [m["role"] for m in waited] == ["assistant", "user"]


def test_managed_answers_waiting_calls_before_the_new_message() -> None:
    events = opening_events(_answered("c1"), "next")
    assert [e["type"] for e in events] == ["user.custom_tool_result", "user.message"]
    assert events[0]["custom_tool_use_id"] == "c1"
    assert [e["type"] for e in opening_events([], "hi")] == ["user.message"]


def test_managed_retried_request_restarts_the_same_turn() -> None:
    t = ManagedTranslator("m")
    usage = SimpleNamespace(
        input_tokens=5, output_tokens=2, cache_read_input_tokens=0, cache_creation_input_tokens=0
    )
    ok = SimpleNamespace(type="span.model_request_end", model_usage=usage, is_error=False)
    stream = [
        SimpleNamespace(type="session.status_running"),
        SimpleNamespace(type="span.model_request_start"),
        # Failed, then retried by the server (session.error with retry_status "retrying").
        SimpleNamespace(type="span.model_request_end", model_usage=usage, is_error=True),
        SimpleNamespace(type="span.model_request_start"),
        # No end at all before the next start: also a retry.
        SimpleNamespace(type="span.model_request_start"),
        ok,
        SimpleNamespace(type="span.model_request_start"),
        ok,
        SimpleNamespace(type="span.model_request_start"),
    ]
    events = [e for ev in stream for e in t.on_event(ev)]
    starts = [e for e in events if isinstance(e, TurnStarted)]
    assert [(e.turn, e.attempt) for e in starts] == [(1, 1), (1, 2), (1, 3), (2, 1), (3, 1)]
    # The failed attempt is not a completed turn.
    assert [e.turn for e in events if isinstance(e, TurnCompleted)] == [1, 2]
