"""Claude Managed Agents backend — the loop runs on Anthropic's servers.

Agents are created from `AgentSpec` with only custom tools (no `agent_toolset_*`, so no built-in
tools). A custom tool call arrives as `agent.custom_tool_use`; it runs through
`RunContext.execute_tool` and the result goes back as `user.custom_tool_result`.

Session state = the managed session id. Managed Agents has no max-turns knob, so the loop limit
is enforced here by interrupting the session.
"""

import asyncio
import hashlib
import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any

import anthropic
from anthropic import AsyncAnthropic

from agent_core.backends._upstream import from_anthropic
from agent_core.context import system_prompt
from agent_core.events import (
    AgentEvent,
    ContextCompacted,
    StopReason,
    TextDelta,
    TurnCompleted,
    TurnStarted,
    Usage,
)
from agent_core.runtime import (
    BackendError,
    BackendResult,
    PendingCall,
    RunContext,
    SessionState,
    ToolOutcome,
)

logger = logging.getLogger("agent_core.backends.managed")

HASH_KEY = "template_hash"
UNSENT_KEY = "managed_unsent_prompts"

_IDLE_STOP: dict[str, StopReason] = {
    "end_turn": "end_turn",
    "refusal": "refusal",
    "budget_reached": "budget",
}


async def _settle(tasks: list[asyncio.Task[None]]) -> None:
    """Wait for tool answers; the first failure cancels the rest and is raised."""
    if not tasks:
        return
    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
    failed = next((t for t in done if not t.cancelled() and t.exception()), None)
    if failed is not None:
        for task in pending:
            task.cancel()
        raise failed.exception()  # type: ignore[misc]
    tasks.clear()


def custom_tool_result(call_id: str, outcome: ToolOutcome) -> dict[str, Any]:
    result: dict[str, Any] = {
        "type": "user.custom_tool_result",
        "custom_tool_use_id": call_id,
        "is_error": outcome.is_error,
    }
    if outcome.content:
        result["content"] = [{"type": "text", "text": outcome.content}]
    return result


def opening_events(
    answered: list[tuple[PendingCall, ToolOutcome]], prompts: list[str]
) -> list[dict[str, Any]]:
    """What a run sends first: results for the calls the session still waits on, then the
    new messages, so the session never sees a message before them."""
    events = [custom_tool_result(call.call_id, outcome) for call, outcome in answered]
    events += [{"type": "user.message", "content": [{"type": "text", "text": p}]} for p in prompts]
    return events


def agent_definition(ctx: RunContext) -> dict[str, Any]:
    spec = ctx.spec
    return {
        "name": spec.name,
        "description": spec.description,
        "model": spec.model,
        "system": system_prompt(spec),
        "tools": [
            {
                "type": "custom",
                "name": t.name,
                "description": t.description,
                "input_schema": t.input_schema(),
            }
            for t in ctx.offered_tools
        ],
    }


def definition_hash(definition: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(definition, sort_keys=True).encode()).hexdigest()[:16]


class ManagedTranslator:
    """Session events -> turn / text / context events.

    `agent.message` carries a whole model request's text and may arrive after
    `span.model_request_end`, so turn.completed is held until the next boundary.
    """

    def __init__(self, model: str) -> None:
        self.model = model
        self.turn = 0
        self.attempt = 0
        self.started = False
        # A model request started and has not ended well: the next start retries it.
        self.unfinished = False
        self._pending_end: TurnCompleted | None = None

    def flush(self, stop_reason: str | None) -> list[AgentEvent]:
        if self._pending_end is None:
            return []
        end, self._pending_end = self._pending_end, None
        end.stop_reason = stop_reason
        return [end]

    def on_event(self, event: Any) -> list[AgentEvent]:
        match event.type:
            case "session.status_running":
                self.started = True
            case "span.model_request_start":
                self.started = True
                out = self.flush(None)
                # After a request that failed or never ended, the server is retrying it.
                if self.unfinished:
                    self.attempt += 1
                else:
                    self.turn, self.attempt = self.turn + 1, 1
                self.unfinished = True
                return [*out, TurnStarted(turn=self.turn, model=self.model, attempt=self.attempt)]
            case "agent.message":
                text = "".join(b.text for b in event.content if b.type == "text")
                return [TextDelta(text=text)] if text else []
            case "span.model_request_end" if getattr(event, "is_error", False):
                # Failed: session.error says whether it is retried; its turn is not done.
                return []
            case "span.model_request_end":
                self.unfinished = False
                u = event.model_usage
                self._pending_end = TurnCompleted(
                    turn=self.turn,
                    stop_reason=None,
                    usage=Usage(
                        input_tokens=u.input_tokens,
                        output_tokens=u.output_tokens,
                        cache_read_tokens=u.cache_read_input_tokens,
                        cache_write_tokens=u.cache_creation_input_tokens,
                    ),
                )
            case "agent.custom_tool_use":
                return self.flush("tool_use")
            case "agent.thread_context_compacted":
                return [ContextCompacted()]
            case "session.status_idle" if self.started:
                return self.flush(event.stop_reason.type)
            case _:
                pass
        return []


class ManagedBackend:
    name = "managed"
    supports_approval = True

    def __init__(self, client: AsyncAnthropic, *, environment_name: str) -> None:
        self._client = client
        self._environment_name = environment_name
        self._environment_id: str | None = None
        self._agent_ids: dict[str, str] = {}
        self._provision_lock = asyncio.Lock()
        self._background: set[asyncio.Task[None]] = set()

    async def run(
        self, ctx: RunContext, prompt: str | None, state: SessionState | None
    ) -> BackendResult:
        try:
            return await self._run(ctx, prompt, state)
        except anthropic.AnthropicError as exc:
            raise from_anthropic(exc) from exc

    async def _run(
        self, ctx: RunContext, prompt: str | None, state: SessionState | None
    ) -> BackendResult:
        sessions = self._client.beta.sessions
        session_id = (state or {}).get("managed_session_id")
        if not session_id:
            environment_id, agent_id = await self._provision(ctx)
            session = await sessions.create(agent=agent_id, environment_id=environment_id)
            session_id = session.id
        keep: SessionState = {"managed_session_id": session_id}
        # Messages a previous run could not send yet (see `_open`) go before this run's.
        carried: list[str] = list((state or {}).get(UNSENT_KEY, []))
        prompts = [*carried, *([prompt] if prompt is not None else [])]

        def kept(unsent: list[str]) -> SessionState:
            return {**keep, UNSENT_KEY: unsent} if unsent else keep

        def settled(unsent: list[str]) -> Awaitable[None]:
            return ctx.checkpoint(kept(unsent))

        translator = ManagedTranslator(ctx.spec.model)
        answering: list[asyncio.Task[None]] = []
        unsent: list[str] = []
        stream = await sessions.events.stream(session_id)
        try:
            async with stream:
                # Stream first, then send: nothing between the two is missed. The session still
                # waits on the calls the previous run stopped at, so their results go first.
                answered = await ctx.resume_pending() if ctx.resume_calls else []
                unsent = await self._open(session_id, answered, prompts, carried, settled=settled)
                first_turn = 0  # turns answering only the results don't count against the messages
                async for event in stream:
                    if (
                        event.type == "span.model_request_start"
                        and not translator.unfinished  # a retry is the same turn
                        and translator.turn - first_turn >= ctx.spec.loop.max_turns
                    ):
                        await self._interrupt(session_id)
                        return BackendResult("max_turns", kept(unsent))

                    for out in translator.on_event(event):
                        await ctx.emit(out)

                    match event.type:
                        case "agent.custom_tool_use":
                            answering.append(
                                asyncio.create_task(self._answer(ctx, session_id, event))
                            )
                        case "session.status_idle" if translator.started:
                            reason = event.stop_reason.type
                            if reason == "requires_action":
                                await _settle(answering)
                                if ctx.pending:
                                    # Leave the session waiting on those calls; the next run
                                    # sends their results.
                                    return BackendResult("approval_required", kept(unsent))
                                continue
                            if reason == "retries_exhausted":
                                raise BackendError(
                                    "UPSTREAM_UNAVAILABLE", "모델 서비스가 응답하지 않습니다."
                                )
                            await _settle(answering)
                            if reason == "end_turn" and unsent:
                                # The session answered the results; now it is free to take the
                                # messages, and its next end_turn idle is theirs.
                                held, unsent = unsent, []
                                await self._deliver(session_id, held, carried, settled)
                                first_turn = translator.turn
                                continue
                            return BackendResult(_IDLE_STOP.get(reason, "end_turn"), kept(unsent))
                        case "session.status_terminated":
                            raise BackendError(
                                "UPSTREAM_SESSION_TERMINATED", "에이전트 세션이 종료되었습니다."
                            )
                        case "session.error" if event.error.retry_status.type != "retrying":
                            logger.warning(
                                "managed session error",
                                extra={"error": event.error.type, "session": session_id},
                            )
                            raise BackendError(
                                "UPSTREAM_ERROR", "에이전트 세션에서 오류가 발생했습니다."
                            )
                        case _:
                            pass
        except BaseException:
            # Failed or client went away: stop the server-side loop too. Fire and forget —
            # we may be cancelled, and the run's outcome no longer depends on it.
            task = asyncio.ensure_future(self._interrupt(session_id))
            self._background.add(task)
            task.add_done_callback(self._background.discard)
            if unsent:
                # This run's own message fails with it; an earlier run's still waits.
                await self._checkpoint_quietly(settled, carried)
            raise
        finally:
            # No tool / subagent work outlives the run.
            for pending in answering:
                pending.cancel()
        if unsent:
            await self._checkpoint_quietly(settled, carried)
        raise BackendError("UPSTREAM_ERROR", "에이전트 세션 스트림이 예기치 않게 끝났습니다.")

    async def _open(
        self,
        session_id: str,
        answered: list[tuple[PendingCall, ToolOutcome]],
        prompts: list[str],
        carried: list[str],
        *,
        settled: Callable[[list[str]], Awaitable[None]],
    ) -> list[str]:
        """Send the results and the messages; return the messages left to send.

        `settled(unsent)` checkpoints what was sent. A session waiting on calls takes only events
        that settle them (a user.message there is a 400), so if the server refuses both in one
        request, the results go alone and the messages wait for the session to answer them and
        go idle - sent while it runs, they could be queued behind a turn that ends the run
        first. `carried` are the messages an earlier run held back (the first of `prompts`)."""
        if answered and prompts:
            try:
                await self._send(session_id, opening_events(answered, prompts))
                await settled([])
                return []
            except anthropic.BadRequestError:
                logger.info("results and messages refused together", extra={"session": session_id})
        if answered:
            sent = await self._answer_waiting(session_id, answered)
            # Running on the results: the messages wait for its idle. Idle: the results were
            # repeats the session ignored (or refused), and no idle would come to release them.
            if prompts and sent and await self._running(session_id):
                await settled(prompts)
                return prompts
        if prompts:
            await self._deliver(session_id, prompts, carried, settled)
        else:
            await settled([])
        return []

    async def _deliver(
        self,
        session_id: str,
        prompts: list[str],
        carried: list[str],
        settled: Callable[[list[str]], Awaitable[None]],
    ) -> None:
        """Send messages; afterwards none of them is held, except those `carried` over from an
        earlier run when the send failed for a reason other than the messages themselves."""
        try:
            await self._send(session_id, opening_events([], prompts))
        except anthropic.BadRequestError:
            # Refused for themselves: sending them again would fail every later run.
            await self._checkpoint_quietly(settled, [])
            raise
        except BaseException:
            # Unavailable or cancelled: the earlier run's messages are not lost. This run's own
            # prompt fails with the run, which the user sees.
            await self._checkpoint_quietly(settled, carried)
            raise
        await settled([])

    @staticmethod
    async def _checkpoint_quietly(
        settled: Callable[[list[str]], Awaitable[None]], unsent: list[str]
    ) -> None:
        # Keep the error that ended the run, not one from saving state after it.
        try:
            await settled(unsent)
        except Exception:
            logger.exception("checkpoint after a failed send failed")

    async def _running(self, session_id: str) -> bool:
        session = await self._client.beta.sessions.retrieve(session_id)
        return session.status in ("running", "rescheduling")

    async def _answer_waiting(
        self, session_id: str, answered: list[tuple[PendingCall, ToolOutcome]]
    ) -> bool:
        """Send the results; False when none was sent (the session waits on none of them)."""
        try:
            await self._send(session_id, opening_events(answered, []))
            return True
        except anthropic.BadRequestError:
            # A call cleared by a failed resume's interrupt may be refused. Resend without the
            # calls that resume already took rather than failing every later run on this session.
            fresh = [(c, o) for c, o in answered if not c.answering]
            if len(fresh) == len(answered):
                raise
            logger.warning(
                "dropped results the session no longer waits on", extra={"session": session_id}
            )
            if not fresh:
                return False
            await self._send(session_id, opening_events(fresh, []))
            return True

    async def _send(self, session_id: str, events: list[dict[str, Any]]) -> None:
        await self._client.beta.sessions.events.send(session_id, events=events)  # type: ignore[arg-type]

    async def _answer(self, ctx: RunContext, session_id: str, event: Any) -> None:
        outcome = await ctx.execute_tool(event.id, event.name, dict(event.input))
        if outcome.pending:
            return
        result = custom_tool_result(event.id, outcome)
        await self._client.beta.sessions.events.send(session_id, events=[result])  # type: ignore[list-item]

    async def _interrupt(self, session_id: str) -> None:
        try:
            await self._client.beta.sessions.events.send(
                session_id, events=[{"type": "user.interrupt"}]
            )
        except anthropic.AnthropicError:
            logger.warning("interrupt failed", extra={"session": session_id})

    async def _provision(self, ctx: RunContext) -> tuple[str, str]:
        """Find or create the environment and an agent matching the current spec.

        A spec change yields a new hash and therefore a new agent; old ones stay until archived.
        """
        definition = agent_definition(ctx)
        digest = definition_hash(definition)
        async with self._provision_lock:
            if self._environment_id is None:
                self._environment_id = await self._find_or_create_environment()
            if digest not in self._agent_ids:
                self._agent_ids[digest] = await self._find_or_create_agent(definition, digest)
            return self._environment_id, self._agent_ids[digest]

    async def _find_or_create_environment(self) -> str:
        async for env in self._client.beta.environments.list():
            if env.name == self._environment_name:
                return env.id
        env = await self._client.beta.environments.create(
            name=self._environment_name,
            config={"type": "cloud", "networking": {"type": "limited"}},
        )
        return env.id

    async def _find_or_create_agent(self, definition: dict[str, Any], digest: str) -> str:
        async for agent in self._client.beta.agents.list():
            if agent.name == definition["name"] and (agent.metadata or {}).get(HASH_KEY) == digest:
                return agent.id
        agent = await self._client.beta.agents.create(**definition, metadata={HASH_KEY: digest})
        return agent.id
