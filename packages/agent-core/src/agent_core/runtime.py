"""Runner + RunContext: the only place events are stamped, tools are executed and totals computed.

Backends translate their native stream into `AgentEvent`s via `ctx.emit` and execute every
tool call via `ctx.execute_tool`. Everything else — envelope, output, usage totals, subagent
delegation, tool validation / timeout / clipping — happens here, once, for all backends.
"""

import asyncio
import copy
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

import anyio
from pydantic import BaseModel, ValidationError

from agent_core.context import DelegateInput, clip, delegate_description
from agent_core.events import (
    AgentEvent,
    ApprovalRequested,
    RunCompleted,
    RunFailed,
    RunStarted,
    StopReason,
    SubagentCompleted,
    SubagentStarted,
    TextDelta,
    ToolCall,
    ToolResult,
    TurnCompleted,
    TurnStarted,
    Usage,
    child_agent_path,
)
from agent_core.observe import Observer
from agent_core.permissions import Decision, PermissionPolicy, Risk, Verdict, decide
from agent_core.spec import AgentSpec
from agent_core.tools import ToolSpec, delegate_tool_name

logger = logging.getLogger("agent_core.runtime")

Sink = Callable[[AgentEvent], Awaitable[None]]
# Time a cancelled run gets to shut its backend down (CLI process, server interrupt, streams).
# Agent SDK needs ~5s per CLI level (MCP bridge grace + graceful exit), nested delegations more.
CLEANUP_TIMEOUT_S = 30.0
SessionState = dict[str, Any]
# Session-state key for tool calls waiting for approval. Owned by the Runner, never by backends.
PENDING_KEY = "pending_approvals"


class BackendError(Exception):
    """Failure a client may see. `message` must not contain internal details."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True)
class BackendResult:
    stop_reason: StopReason
    state: SessionState | None
    """Backend-specific JSON needed to continue the session next run (None = nothing to keep)."""


class Backend(Protocol):
    name: str
    supports_approval: bool
    """True when the backend can stop at a call that waits for approval and answer it in a later
    run (`ToolOutcome.pending`, `RunContext.resume_pending`). Otherwise such calls are not run."""

    async def run(
        self, ctx: RunContext, prompt: str | None, state: SessionState | None
    ) -> BackendResult:
        """Answer `ctx.resume_calls` first (`resume_pending`, then `checkpoint`), then send
        `prompt` if any. `prompt=None`: no new message, only continue after the answers."""
        ...


class SessionStore(Protocol):
    async def load_state(self, session_id: str) -> SessionState | None: ...

    async def save_state(self, session_id: str, state: SessionState | None) -> None: ...


@dataclass(frozen=True)
class ToolOutcome:
    content: str
    is_error: bool
    pending: bool = False
    """Waits for approval: send the model nothing for this call and stop the run after the turn."""


@dataclass(frozen=True)
class PendingCall:
    call_id: str
    name: str
    input: dict[str, Any]
    answering: bool = False
    """A resume already took this call. If that run died before its checkpoint, the call may
    have run: it is reported as interrupted and never run again."""


INTERRUPTED = (
    "Interrupted: this call was approved but the run stopped before its result was saved. "
    "It may or may not have taken effect. Check before doing it again."
)


class RunContext:
    """One agent run (root or subagent) inside a Runner run."""

    def __init__(
        self,
        *,
        run_id: str,
        spec: AgentSpec,
        backend: Backend,
        sink: Sink,
        agent_path: str = "main",
        policy: PermissionPolicy | None = None,
        can_pause: bool = False,
    ) -> None:
        self.run_id = run_id
        self.spec = spec
        # The agent's own policy, tightened by what is above it (settings, parent agent).
        self._above = policy
        # Only the root run of a backend that supports it stops for approval. A subagent's run is
        # not resumable on its own, so its calls that need approval are refused instead.
        self.can_pause = can_pause
        self._approvals: dict[str, bool] = {}
        self.resume_calls: tuple[PendingCall, ...] = ()
        """Calls a previous run stopped at. The backend answers them first (`resume_pending`)."""
        self._checkpoint: Callable[[SessionState | None], Awaitable[None]] | None = None
        self.checkpointed = False
        self.pending: list[PendingCall] = []
        # Always concrete (auto_allow set), so passing it on can never mean "narrow nothing".
        self.policy = spec.permissions.tightened(policy or PermissionPolicy())
        self.backend = backend
        self.agent_path = agent_path
        self._sink = sink
        self._turn_text: list[str] = []
        self.output = ""
        """Text of this agent's final turn — the run's answer."""
        self.tools: dict[str, ToolSpec] = {t.name: t for t in spec.tools}
        self._subagents: dict[str, AgentSpec] = {}
        for sub in spec.subagents:
            name = delegate_tool_name(sub.name)
            self._subagents[name] = sub
            self.tools[name] = _delegate_tool(sub)

    @property
    def offered_tools(self) -> list[ToolSpec]:
        """Tools the model is shown. Denied tools are left out so it does not keep trying."""
        return [t for t in self.tools.values() if t.name not in self.policy.deny]

    def _child_policy(self) -> PermissionPolicy:
        """What a subagent inherits: the settings above this agent and this agent's ask / deny
        lists. Not this agent's auto_allow: a read-only orchestrator may delegate to a
        subagent that is allowed to reach the network."""
        own = PermissionPolicy(ask=self.policy.ask, deny=self.policy.deny)
        return own.tightened(self._above)

    async def emit(self, event: AgentEvent) -> None:
        event.agent = self.agent_path
        match event:
            case TurnStarted():
                self._turn_text = []
            case TextDelta(text=text):
                self._turn_text.append(text)
            case TurnCompleted():
                self.output = "".join(self._turn_text)
            case _:
                pass
        await self._sink(event)

    async def execute_tool(self, call_id: str, name: str, raw_input: dict[str, Any]) -> ToolOutcome:
        """Run one tool call. Never raises except BackendError (the run must fail)."""
        spec = self.tools.get(name)
        decision = decide(spec, self.policy) if spec is not None else None
        answer = self._approvals.get(call_id)
        approved = False
        if decision is not None and decision.verdict is not Verdict.DENY and answer is False:
            # A person declined this exact call: it never runs, whatever the policy says now.
            decision = Decision(Verdict.DENY, "the user declined this call")
        elif decision is not None and decision.verdict in (Verdict.ASK, Verdict.HUMAN_ONLY):
            if answer:
                decision, approved = Decision(Verdict.ALLOW, "approved by a person"), True
            elif self.can_pause:
                return await self._wait_for_approval(call_id, name, raw_input, decision)
        refused = decision is not None and decision.verdict is not Verdict.ALLOW
        # A refused delegation is reported as a tool call: no subagent ever started.
        sub = None if refused else self._subagents.get(name)
        if sub is not None:
            task = raw_input.get("task")
            await self.emit(
                SubagentStarted(
                    call_id=call_id,
                    name=sub.name,
                    task=task if isinstance(task, str) else "",
                    permission="approved" if approved else "allow",
                )
            )
        else:
            await self.emit(
                ToolCall(
                    call_id=call_id,
                    name=name,
                    input=raw_input,
                    permission="approved"
                    if approved
                    else (decision.verdict if decision else "allow"),
                )
            )

        started = time.perf_counter()
        if decision is not None and refused:
            content, is_error = _refusal(decision), True
        elif sub is not None:
            content, is_error = await self._delegate(sub, call_id, raw_input)
        else:
            content, is_error = await self._invoke(spec, name, raw_input)
        content = clip(content, self.spec.context.tool_result_max_chars)
        duration_ms = round((time.perf_counter() - started) * 1000)

        if sub is not None:
            await self.emit(
                SubagentCompleted(
                    call_id=call_id,
                    name=sub.name,
                    output=content,
                    is_error=is_error,
                    duration_ms=duration_ms,
                )
            )
        else:
            await self.emit(
                ToolResult(
                    call_id=call_id,
                    name=name,
                    output=content,
                    is_error=is_error,
                    duration_ms=duration_ms,
                )
            )
        return ToolOutcome(content=content, is_error=is_error)

    def resume(
        self,
        calls: Sequence[PendingCall],
        approvals: Mapping[str, bool],
        checkpoint: Callable[[SessionState | None], Awaitable[None]],
    ) -> None:
        """Calls a previous run stopped at and the person's answers; an unanswered one is
        declined, so it can never wait twice or run unapproved."""
        self.resume_calls = tuple(calls)
        self._approvals = {c.call_id: bool(approvals.get(c.call_id)) for c in calls}
        self._checkpoint = checkpoint

    async def checkpoint(self, state: SessionState | None) -> None:
        """Save the backend state right after the resumed calls' results are in it (or sent).
        From here on a failed run cannot answer those calls a second time."""
        if self._checkpoint is not None:
            await asyncio.shield(self._checkpoint(state))
        self.checkpointed = True

    async def _wait_for_approval(
        self, call_id: str, name: str, raw_input: dict[str, Any], decision: Decision
    ) -> ToolOutcome:
        permission = "human_only" if decision.verdict is Verdict.HUMAN_ONLY else "ask"
        await self.emit(
            ToolCall(call_id=call_id, name=name, input=raw_input, permission=permission)
        )
        await self.emit(
            ApprovalRequested(
                call_id=call_id,
                name=name,
                input=raw_input,
                permission=permission,
                reason=decision.reason,
            )
        )
        self.pending.append(PendingCall(call_id=call_id, name=name, input=raw_input))
        return ToolOutcome(content="", is_error=False, pending=True)

    async def resume_pending(self) -> list[tuple[PendingCall, ToolOutcome]]:
        """Answer the calls a previous run stopped at, as approved or declined. A backend calls
        this before sending the new prompt (if any), then `checkpoint`s the result."""
        outcomes = await gather_all(*(self._resume_one(c) for c in self.resume_calls))
        # The answers are spent: a replayed call id in this run asks again.
        self._approvals = {}
        return list(zip(self.resume_calls, outcomes, strict=True))

    async def _resume_one(self, call: PendingCall) -> ToolOutcome:
        if not call.answering:
            return await self.execute_tool(call.call_id, call.name, call.input)
        await self.emit(
            ToolResult(
                call_id=call.call_id,
                name=call.name,
                output=INTERRUPTED,
                is_error=True,
                duration_ms=0,
            )
        )
        return ToolOutcome(content=INTERRUPTED, is_error=True)

    async def _invoke(
        self, spec: ToolSpec | None, name: str, raw_input: dict[str, Any]
    ) -> tuple[str, bool]:
        # Every failure goes back to the model as an error result so it can recover or explain.
        if spec is None:
            return f"Unknown tool: {name}", True
        args = _validate(spec.input_model, raw_input)
        if isinstance(args, str):
            return args, True
        timeout = spec.timeout_s or self.spec.loop.tool_timeout_s
        try:
            result = await asyncio.wait_for(spec.handler(args), timeout)
        except TimeoutError:
            return f"Tool timed out after {timeout}s", True
        except BackendError:
            raise
        except Exception as exc:
            logger.exception("tool failed", extra={"tool": name, "agent": self.agent_path})
            return f"Tool failed: {type(exc).__name__}: {exc}"[:2000], True
        if not isinstance(result, str):
            return f"Tool returned {type(result).__name__}, expected text", True
        return result, False

    async def _delegate(
        self, sub: AgentSpec, call_id: str, raw_input: dict[str, Any]
    ) -> tuple[str, bool]:
        args = _validate(DelegateInput, raw_input)
        if isinstance(args, str):
            return args, True
        assert isinstance(args, DelegateInput)  # noqa: S101 — narrowed by _validate(DelegateInput)
        child = RunContext(
            run_id=self.run_id,
            spec=sub,
            backend=self.backend,
            sink=self._sink,
            agent_path=child_agent_path(self.agent_path, sub.name, call_id),
            policy=self._child_policy(),
        )
        # A child's BackendError propagates: the whole run fails, as on every backend.
        result = await self.backend.run(child, args.task, None)
        if result.stop_reason != "end_turn":
            return (
                f"{child.output}\n\n[subagent stopped early: {result.stop_reason}]".strip(),
                False,
            )
        return child.output, False


def _refusal(decision: Decision) -> str:
    """What the model reads for a call that did not run. It must not retry the same call."""
    if decision.verdict is Verdict.DENY:
        return f"Not allowed: {decision.reason}. Do not retry; continue without this tool."
    return (
        f"Not run: {decision.reason}, and this run cannot ask for approval. "
        "Do not retry; say what you wanted to do and why in your reply."
    )


def _json_numbers(value: Any) -> Any:
    """`5.0` -> `5`, as a JavaScript round-trip does (the Agent SDK's CLI), so whole-number
    floats validate the same on every backend."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {k: _json_numbers(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_json_numbers(v) for v in value]
    return value


def _validate(model: type[BaseModel], raw_input: dict[str, Any]) -> BaseModel | str:
    raw_input = _json_numbers(raw_input)
    try:
        # Strict JSON mode, nested models included: accepts what JSON Schema accepts
        # (enum strings, ISO datetimes) and nothing it rejects (`"5"` for an int).
        return model.model_validate_json(json.dumps(raw_input), strict=True)
    except ValidationError as exc:
        return f"Invalid input: {exc.errors(include_url=False, include_context=False)}"


def _delegate_tool(sub: AgentSpec) -> ToolSpec:
    async def unreachable(args: Any) -> str:
        raise RuntimeError("delegation runs through RunContext.execute_tool")

    return ToolSpec(
        name=delegate_tool_name(sub.name),
        description=delegate_description(sub),
        input_model=DelegateInput,
        handler=unreachable,
        kind="subagent",
        # The subagent's own tool calls are gated one by one, under this run's policy too.
        risk=Risk.READ,
    )


async def gather_all[T](*aws: Coroutine[Any, Any, T]) -> list[T]:
    """`asyncio.gather` that cancels the rest when one fails — no orphaned tool or subagent work
    keeps running after the run has already failed."""
    try:
        async with asyncio.TaskGroup() as group:
            tasks = [group.create_task(aw) for aw in aws]
    except BaseExceptionGroup as failed:
        raise first_error(failed) from None
    return [task.result() for task in tasks]


def first_error(group: BaseExceptionGroup[Any]) -> BaseException:
    leaves: list[BaseException] = []

    def walk(exc: BaseException) -> None:
        if isinstance(exc, BaseExceptionGroup):
            for inner in exc.exceptions:
                walk(inner)
        else:
            leaves.append(exc)

    walk(group)
    return next((e for e in leaves if isinstance(e, BackendError)), leaves[0])


class Runner:
    def __init__(
        self,
        backends: Mapping[str, Backend],
        store: SessionStore,
        *,
        run_timeout_s: float | None = None,
    ) -> None:
        self._backends = dict(backends)
        self._store = store
        # Upper bound for one run, subagents included. Callers rely on it to reap stale runs.
        self.run_timeout_s = run_timeout_s

    @property
    def backend_names(self) -> list[str]:
        return sorted(self._backends)

    async def stream(
        self,
        *,
        spec: AgentSpec,
        prompt: str | None,
        backend: str,
        session_id: str,
        run_id: str | None = None,
        permissions: PermissionPolicy | None = None,
        approvals: Mapping[str, bool] | None = None,
    ) -> AsyncIterator[AgentEvent]:
        """Run one turn of a session. Closing the iterator cancels the run.

        `permissions` (user or deployment settings) can only tighten `spec.permissions`.
        `approvals` answers the calls the previous run stopped at (call id -> approved); a call
        left out is declined. `prompt=None` only resumes them; a prompt declines what is left
        unanswered and continues with the new message."""
        impl = self._backends[backend]
        run_id = run_id or uuid.uuid4().hex
        queue: asyncio.Queue[AgentEvent | None] = asyncio.Queue()
        observer = Observer(run_id=run_id, agent=spec.name, backend=backend)
        seq = 0

        async def sink(event: AgentEvent) -> None:
            nonlocal seq
            seq += 1
            event.run_id, event.seq, event.ts = run_id, seq, time.time()
            observer.on_event(event)
            await queue.put(event)

        root = RunContext(
            run_id=run_id,
            spec=spec,
            backend=impl,
            sink=sink,
            policy=permissions,
            can_pause=getattr(impl, "supports_approval", False),
        )

        async def drive() -> None:
            started = time.perf_counter()
            try:
                await root.emit(
                    RunStarted(backend=backend, model=spec.model, session_id=session_id)
                )
                # Shielded: cancelling mid-query can leave the DB connection locked.
                state = await asyncio.shield(self._store.load_state(session_id))
                state, held = _take_pending(state)
                waiting = {c.call_id for c in held if not c.answering}
                if approvals and not set(approvals) <= waiting:
                    raise BackendError(
                        "APPROVAL_MISMATCH", "승인을 기다리는 도구 호출과 맞지 않습니다."
                    )
                if prompt is None and not waiting:
                    raise BackendError("NOTHING_TO_RESUME", "승인을 기다리는 도구 호출이 없습니다.")
                if held:
                    # Taken before anything runs: a resume that dies midway must not leave these
                    # calls answerable again, or an approved side effect could happen twice.
                    taken = [{**vars(c), "answering": True} for c in held]
                    await asyncio.shield(
                        self._store.save_state(session_id, {**(state or {}), PENDING_KEY: taken})
                    )

                async def checkpoint(saved: SessionState | None) -> None:
                    await self._store.save_state(session_id, saved)

                root.resume(held, approvals or {}, checkpoint)
                async with asyncio.timeout(self.run_timeout_s):
                    result = await impl.run(root, prompt, state)
                if held and not root.checkpointed:
                    raise RuntimeError(f"{backend}: answered resumed calls without a checkpoint")
                saved = result.state
                if root.pending:
                    saved = {
                        **(saved or {}),
                        PENDING_KEY: [vars(c) for c in root.pending],
                    }
                await asyncio.shield(self._store.save_state(session_id, saved))
                await root.emit(
                    RunCompleted(
                        session_id=session_id,
                        stop_reason=result.stop_reason,
                        output=root.output,
                        turns=observer.turns,
                        usage=observer.usage or Usage.zero(),
                        duration_ms=round((time.perf_counter() - started) * 1000),
                    )
                )
            except BackendError as exc:
                await root.emit(RunFailed(code=exc.code, message=exc.message))
            except TimeoutError:
                await root.emit(
                    RunFailed(code="RUN_TIMEOUT", message="실행 시간이 제한을 넘었습니다.")
                )
            except Exception:
                logger.exception("agent run failed", extra={"run_id": run_id, "backend": backend})
                await root.emit(
                    RunFailed(
                        code="AGENT_RUN_FAILED", message="에이전트 실행 중 오류가 발생했습니다."
                    )
                )
            finally:
                await queue.put(None)

        task = asyncio.create_task(drive())
        try:
            while (event := await queue.get()) is not None:
                yield event
        finally:
            if not task.done():
                task.cancel()
                # Wait without awaiting the task itself: under anyio (sse-starlette) a cancelled
                # host is re-cancelled every loop, and awaiting `task` would forward each one into
                # it — cutting backend cleanup (CLI shutdown, stream close) at its first await.
                with anyio.move_on_after(CLEANUP_TIMEOUT_S, shield=True):
                    await asyncio.wait({task})
            observer.close()


def _take_pending(state: SessionState | None) -> tuple[SessionState | None, list[PendingCall]]:
    """Split the Runner's held calls off the backend's state."""
    if not state or PENDING_KEY not in state:
        return state, []
    rest = {k: v for k, v in state.items() if k != PENDING_KEY}
    held = [
        PendingCall(
            call_id=c["call_id"],
            name=c["name"],
            input=c["input"],
            answering=bool(c.get("answering")),
        )
        for c in state[PENDING_KEY]
    ]
    return rest or None, held


def pending_call_ids(state: SessionState | None) -> list[str]:
    """Call ids a session waits on an answer for — to check an approval request up front."""
    return [c.call_id for c in _take_pending(state)[1] if not c.answering]


class InMemorySessionStore:
    """Process memory. For tests and single-process demos only."""

    def __init__(self) -> None:
        self._states: dict[str, SessionState | None] = {}

    async def load_state(self, session_id: str) -> SessionState | None:
        return copy.deepcopy(self._states.get(session_id))

    async def save_state(self, session_id: str, state: SessionState | None) -> None:
        # Copy, like a database would: a backend keeps changing what it checkpointed.
        self._states[session_id] = copy.deepcopy(state)
