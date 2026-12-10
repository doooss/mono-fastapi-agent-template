"""Native stream -> AgentEvent translation. Inputs use the real SDK types / raw event shapes."""

import asyncio
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import anthropic
import pytest
from anthropic.types.beta import BetaMessage
from claude_agent_sdk import ResultMessage

from agent_core import (
    AgentSpec,
    BackendError,
    ContextCompacted,
    ContextEdited,
    InMemorySessionStore,
    LoopPolicy,
    Risk,
    RunCompleted,
    RunFailed,
    Runner,
    TextDelta,
    ToolInput,
    TurnCompleted,
    TurnStarted,
    tool,
)
from agent_core.backends.agent_sdk import (
    AgentSdkBackend,
    CallIds,
    StreamTranslator,
    result_stop_reason,
)
from agent_core.backends.managed import (
    UNSENT_KEY,
    ManagedBackend,
    ManagedTranslator,
    opening_events,
)
from agent_core.backends.messages import answer_resumed, append_user, context_events
from agent_core.runtime import PENDING_KEY, PendingCall, ToolOutcome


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
    events = opening_events(_answered("c1"), ["next"])
    assert [e["type"] for e in events] == ["user.custom_tool_result", "user.message"]
    assert events[0]["custom_tool_use_id"] == "c1"
    assert [e["type"] for e in opening_events([], ["hi"])] == ["user.message"]


class _Sends:
    """Records each events.send (call ids, message texts); refuses what `refuse` says no to,
    as the API does. Streams `events` to each run."""

    def __init__(self, refuse: Any, events: list[Any] | None = None) -> None:
        self.refuse = refuse
        self.events = events or []
        self.sent: list[list[str]] = []
        self.status = "running"  # what sessions.retrieve reports after the results
        sessions = SimpleNamespace(events=self, retrieve=self.retrieve)
        self.backend = ManagedBackend(
            SimpleNamespace(beta=SimpleNamespace(sessions=sessions)),  # type: ignore[arg-type]
            environment_name="env",
        )

    async def send(self, session_id: str, *, events: list[dict[str, Any]]) -> None:
        ids = [
            e.get("custom_tool_use_id")
            or (e["content"][0]["text"] if "content" in e else e["type"])
            for e in events
        ]
        if ids == ["user.interrupt"]:  # a failed run stops the session; not what these check
            return
        refused = self.refuse(ids)
        if isinstance(refused, Exception):
            raise refused
        if refused:
            response = SimpleNamespace(request=None, status_code=400, headers={})
            raise anthropic.BadRequestError("refused", response=cast(Any, response), body=None)
        self.sent.append(ids)

    async def retrieve(self, session_id: str) -> Any:
        return SimpleNamespace(status=self.status)

    async def stream(self, session_id: str) -> _Stream:
        return _Stream(self.events)

    def open(
        self, answered: list[tuple[PendingCall, ToolOutcome]], prompts: list[str]
    ) -> list[str]:
        async def settled(unsent: list[str]) -> None:
            self.sent.append(["checkpoint", *unsent])

        return asyncio.run(self.backend._open("s", answered, prompts, [], settled=settled))


class _Stream:
    def __init__(self, events: list[Any]) -> None:
        self.events = events

    async def __aenter__(self) -> _Stream:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def __aiter__(self) -> Any:
        for event in self.events:
            yield event


def _taken(*ids: str) -> list[tuple[PendingCall, ToolOutcome]]:
    return [
        (PendingCall(call_id=i, name="t", input={}, answering=True), ToolOutcome(i, True))
        for i in ids
    ]


def _waiting_on_calls(ids: list[str]) -> bool:
    # While calls wait, only events that settle them are accepted: a user.message there is 400.
    return any(not i.startswith("c") for i in ids) and any(i.startswith("c") for i in ids)


def test_managed_sends_results_and_message_together_when_accepted() -> None:
    api = _Sends(lambda ids: False)
    assert api.open(_answered("c1"), ["next"]) == []
    assert api.sent == [["c1", "next"], ["checkpoint"]]


def test_managed_holds_the_message_back_when_refused_with_the_results() -> None:
    # The results go alone and are checkpointed with the message still to send.
    api = _Sends(_waiting_on_calls)
    assert api.open(_answered("c1", "c2"), ["next"]) == ["next"]
    assert api.sent == [["c1", "c2"], ["checkpoint", "next"]]


def test_managed_only_results_or_only_messages_go_in_one_request() -> None:
    api = _Sends(lambda ids: False)
    assert api.open(_answered("c1"), []) == []
    assert api.open([], ["old", "hi"]) == []
    # A message held from an earlier run is checkpointed away once sent.
    assert api.sent == [["c1"], ["checkpoint"], ["old", "hi"], ["checkpoint"]]


def test_managed_sends_the_message_at_once_when_no_result_is_still_waited_on() -> None:
    # A failed resume's interrupt cleared the call it took: the session waits on nothing, so
    # holding the message back would wait for an idle that never comes.
    api = _Sends(lambda ids: "old" in ids)
    assert api.open(_taken("old"), ["next"]) == []
    assert api.sent == [["next"], ["checkpoint"]]


def test_managed_sends_the_message_at_once_when_the_results_did_not_resume_the_session() -> None:
    # A failed resume had already sent them: accepted and ignored, the session stays idle and
    # no idle would come to release a held message.
    api = _Sends(_waiting_on_calls)
    api.status = "idle"
    assert api.open(_taken("c1"), ["next"]) == []
    assert api.sent == [["c1"], ["next"], ["checkpoint"]]


def test_managed_holds_the_message_when_a_taken_call_was_still_waited_on() -> None:
    # A resume that died before sending leaves the session waiting: the results resume it.
    api = _Sends(_waiting_on_calls)
    assert api.open(_taken("c1"), ["next"]) == ["next"]
    assert api.sent == [["c1"], ["checkpoint", "next"]]


def test_managed_drops_only_results_a_failed_resume_took() -> None:
    api = _Sends(lambda ids: "old" in ids)
    assert api.open([*_taken("old"), *_answered("c2")], ["next"]) == ["next"]
    assert api.sent == [["c2"], ["checkpoint", "next"]]


@pytest.mark.parametrize("prompts", [[], ["next"]])
def test_managed_refused_fresh_results_fail_the_run(prompts: list[str]) -> None:
    api = _Sends(lambda ids: "c1" in ids)
    with pytest.raises(anthropic.BadRequestError):
        api.open(_answered("c1"), prompts)
    assert api.sent == []


def _turn(text: str, stop: str = "end_turn") -> list[Any]:
    usage = SimpleNamespace(
        input_tokens=1, output_tokens=1, cache_read_input_tokens=0, cache_creation_input_tokens=0
    )
    return [
        SimpleNamespace(type="session.status_running"),
        SimpleNamespace(type="span.model_request_start"),
        SimpleNamespace(type="agent.message", content=[SimpleNamespace(type="text", text=text)]),
        SimpleNamespace(type="span.model_request_end", model_usage=usage),
        SimpleNamespace(type="session.status_idle", stop_reason=SimpleNamespace(type=stop)),
    ]


class _NoInput(ToolInput):
    pass


@tool(risk=Risk.EXTERNAL)
async def send_mail(args: _NoInput) -> str:
    """Sends mail: waits for approval."""
    return "sent"


async def _run_managed(
    api: _Sends, store: InMemorySessionStore, prompt: str, max_turns: int = 20
) -> Any:
    agent = AgentSpec(
        name="a",
        description="d",
        model="m",
        instructions=("x",),
        tools=(send_mail,),
        loop=LoopPolicy(max_turns=max_turns),
    )
    runner = Runner({"managed": api.backend}, store)
    events = [
        e
        async for e in runner.stream(spec=agent, prompt=prompt, backend="managed", session_id="s1")
    ]
    return events[-1]


def test_managed_run_sends_a_held_message_once_the_results_are_answered() -> None:
    api = _Sends(_waiting_on_calls, [*_turn("about the refused call"), *_turn("the reply")])
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> Any:
        await store.save_state("s1", {"managed_session_id": "sess", PENDING_KEY: [call]})
        return await _run_managed(api, store, "next")

    done = asyncio.run(run())
    assert api.sent == [["c1"], ["next"]]
    assert isinstance(done, RunCompleted)
    assert (done.output, done.turns) == ("the reply", 2)
    assert asyncio.run(store.load_state("s1")) == {"managed_session_id": "sess"}


def test_managed_run_that_fails_after_sending_a_held_message_does_not_send_it_again() -> None:
    error = SimpleNamespace(
        type="session.error",
        error=SimpleNamespace(type="unknown_error", retry_status=SimpleNamespace(type="terminal")),
    )
    api = _Sends(_waiting_on_calls, [*_turn("about the refused call"), error])
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> Any:
        await store.save_state("s1", {"managed_session_id": "sess", PENDING_KEY: [call]})
        return await _run_managed(api, store, "next")

    assert isinstance(asyncio.run(run()), RunFailed)
    assert api.sent == [["c1"], ["next"]]
    assert UNSENT_KEY not in (asyncio.run(store.load_state("s1")) or {})


def _resume_with(api: _Sends, prompt: str, **kw: Any) -> tuple[Any, Any]:
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> tuple[Any, Any]:
        await store.save_state("s1", {"managed_session_id": "sess", PENDING_KEY: [call]})
        done = await _run_managed(api, store, prompt, **kw)
        return done, await store.load_state("s1")

    return asyncio.run(run())


def test_managed_turns_answering_only_the_results_leave_the_message_its_budget() -> None:
    api = _Sends(_waiting_on_calls, [*_turn("about the refused call"), *_turn("the reply")])
    done, _ = _resume_with(api, "next", max_turns=1)
    assert isinstance(done, RunCompleted)
    assert (done.stop_reason, done.output) == ("end_turn", "the reply")


def test_managed_held_message_refused_for_itself_is_not_sent_again() -> None:
    api = _Sends(lambda ids: _waiting_on_calls(ids) or "bad" in ids, _turn("about the call"))
    done, state = _resume_with(api, "bad")
    assert isinstance(done, RunFailed)
    assert api.sent == [["c1"]]
    assert UNSENT_KEY not in state


def test_managed_held_message_sent_by_a_run_that_then_fails_is_not_sent_again() -> None:
    error = SimpleNamespace(
        type="session.error",
        error=SimpleNamespace(type="unknown_error", retry_status=SimpleNamespace(type="terminal")),
    )
    api = _Sends(lambda ids: False, [error])
    store = InMemorySessionStore()

    async def run() -> Any:
        await store.save_state("s1", {"managed_session_id": "sess", UNSENT_KEY: ["next"]})
        return await _run_managed(api, store, "again")

    assert isinstance(asyncio.run(run()), RunFailed)
    assert api.sent == [["next", "again"]]
    assert asyncio.run(store.load_state("s1")) == {"managed_session_id": "sess"}


def _unavailable() -> Exception:
    response = SimpleNamespace(request=None, status_code=500, headers={})
    return anthropic.InternalServerError("down", response=cast(Any, response), body=None)


def test_managed_carried_message_survives_a_send_that_fails_for_other_reasons() -> None:
    api = _Sends(lambda ids: _unavailable())
    store = InMemorySessionStore()

    async def run() -> Any:
        await store.save_state("s1", {"managed_session_id": "sess", UNSENT_KEY: ["next"]})
        return await _run_managed(api, store, "again")

    done = asyncio.run(run())
    assert isinstance(done, RunFailed)
    assert done.code == "UPSTREAM_UNAVAILABLE"
    assert asyncio.run(store.load_state("s1")) == {
        "managed_session_id": "sess",
        UNSENT_KEY: ["next"],
    }


def test_managed_held_message_survives_a_late_send_that_fails_for_other_reasons() -> None:
    def refuse(ids: list[str]) -> Any:
        return _unavailable() if ids == ["old", "new"] else _waiting_on_calls(ids)

    api = _Sends(refuse, _turn("about the call"))
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> Any:
        state = {"managed_session_id": "sess", PENDING_KEY: [call], UNSENT_KEY: ["old"]}
        await store.save_state("s1", state)
        return await _run_managed(api, store, "new")

    done = asyncio.run(run())
    assert isinstance(done, RunFailed)
    assert done.code == "UPSTREAM_UNAVAILABLE"
    # The earlier run's message stays; this run's own failed with it.
    assert asyncio.run(store.load_state("s1")) == {
        "managed_session_id": "sess",
        UNSENT_KEY: ["old"],
    }


def test_managed_run_stopped_for_approval_keeps_the_held_message() -> None:
    ask = SimpleNamespace(type="agent.custom_tool_use", id="c2", name="send_mail", input={})
    idle = SimpleNamespace(
        type="session.status_idle", stop_reason=SimpleNamespace(type="requires_action")
    )
    api = _Sends(_waiting_on_calls, [*_turn("about the call")[:3], ask, idle])
    done, state = _resume_with(api, "next")
    assert isinstance(done, RunCompleted)
    assert done.stop_reason == "approval_required"
    assert state[UNSENT_KEY] == ["next"]


def test_managed_failed_send_reports_its_own_error_when_saving_state_fails() -> None:
    api = _Sends(lambda ids: _unavailable())

    async def settled(unsent: list[str]) -> None:
        raise RuntimeError("db down")

    with pytest.raises(anthropic.InternalServerError):
        asyncio.run(api.backend._open("s", [], ["next"], ["next"], settled=settled))


def test_managed_run_failing_before_it_sends_held_messages_keeps_only_earlier_ones() -> None:
    error = SimpleNamespace(
        type="session.error",
        error=SimpleNamespace(type="unknown_error", retry_status=SimpleNamespace(type="terminal")),
    )
    api = _Sends(_waiting_on_calls, [*_turn("about the call")[:2], error])
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> Any:
        state = {"managed_session_id": "sess", PENDING_KEY: [call], UNSENT_KEY: ["old"]}
        await store.save_state("s1", state)
        return await _run_managed(api, store, "new")

    done = asyncio.run(run())
    assert isinstance(done, RunFailed)
    assert done.code == "UPSTREAM_ERROR"
    assert api.sent == [["c1"]]
    # "new" failed with the run, which the user sees; "old" still waits for the next run.
    assert asyncio.run(store.load_state("s1")) == {
        "managed_session_id": "sess",
        UNSENT_KEY: ["old"],
    }


def test_managed_held_messages_refused_late_are_dropped_with_earlier_ones() -> None:
    api = _Sends(lambda ids: _waiting_on_calls(ids) or "old" in ids, _turn("about the call"))
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> Any:
        state = {"managed_session_id": "sess", PENDING_KEY: [call], UNSENT_KEY: ["old"]}
        await store.save_state("s1", state)
        return await _run_managed(api, store, "new")

    assert isinstance(asyncio.run(run()), RunFailed)
    assert asyncio.run(store.load_state("s1")) == {"managed_session_id": "sess"}


def test_managed_run_stopped_by_max_turns_keeps_the_held_message() -> None:
    start = SimpleNamespace(type="span.model_request_start")
    api = _Sends(_waiting_on_calls, [*_turn("about the call")[:4], start])
    done, state = _resume_with(api, "next", max_turns=1)
    assert isinstance(done, RunCompleted)
    assert done.stop_reason == "max_turns"
    assert state[UNSENT_KEY] == ["next"]


def test_managed_run_that_stops_first_keeps_the_held_message_for_the_next() -> None:
    api = _Sends(_waiting_on_calls, _turn("declined", stop="refusal"))
    store = InMemorySessionStore()
    call = {"call_id": "c1", "name": "t", "input": {}}

    async def run() -> tuple[Any, Any]:
        await store.save_state("s1", {"managed_session_id": "sess", PENDING_KEY: [call]})
        first = await _run_managed(api, store, "next")
        api.events = _turn("both")
        return first, await _run_managed(api, store, "again")

    first, second = asyncio.run(run())
    assert isinstance(first, RunCompleted)
    assert first.stop_reason == "refusal"
    assert isinstance(second, RunCompleted)
    assert second.output == "both"
    assert api.sent == [["c1"], ["next", "again"]]
    assert asyncio.run(store.load_state("s1")) == {"managed_session_id": "sess"}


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
