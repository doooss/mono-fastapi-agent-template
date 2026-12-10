"""Backend-neutral event contract.

Every backend emits only these events. SSE, logs, traces, run totals and the final output are
derived from this stream alone, so the three backends are rendered and observed the same way.
"""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, computed_field

StopReason = Literal["end_turn", "max_turns", "refusal", "budget", "cancelled", "approval_required"]
"""`approval_required`: the run stopped at tool calls that wait for a person (`approval.requested`).
The next run of the session answers them by `call_id`."""


_COUNTS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")


def _plus(a: int | None, b: int | None) -> int | None:
    return None if a is None and b is None else (a or 0) + (b or 0)


class Usage(BaseModel):
    """Token counts. A count the provider did not send is None, not 0: unknown is not free."""

    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    partial: bool = False
    """A total over model calls where some did not report input or output: a lower bound.
    Cache counts are summed over the calls that sent them; a provider that sends them on some
    calls only does not make the input / output totals look incomplete."""

    @computed_field  # type: ignore[prop-decorator]
    @property
    def context_tokens(self) -> int | None:
        # Prompt size the model saw. Uncached input alone undercounts once caching kicks in.
        if self.input_tokens is None:
            return None
        return self.input_tokens + (self.cache_read_tokens or 0) + (self.cache_write_tokens or 0)

    @classmethod
    def zero(cls) -> Usage:
        """The total of no model calls: known to be nothing."""
        return cls(input_tokens=0, output_tokens=0, cache_read_tokens=0, cache_write_tokens=0)

    def __add__(self, other: Usage) -> Usage:
        mine, theirs = [getattr(self, f) for f in _COUNTS], [getattr(other, f) for f in _COUNTS]
        return Usage(
            **{f: _plus(a, b) for f, a, b in zip(_COUNTS, mine, theirs, strict=True)},
            partial=self.partial
            or other.partial
            or any((a is None) != (b is None) for a, b in zip(mine[:2], theirs[:2], strict=True)),
        )


def child_agent_path(parent: str, name: str, call_id: str) -> str:
    """`agent` of a delegated run. The call id keeps parallel runs of one subagent apart."""
    return f"{parent}/{name}#{call_id}"


class _Event(BaseModel):
    # Envelope: `agent` is set by RunContext, the rest by the Runner. Backends leave defaults.
    run_id: str = ""
    seq: int = 0
    ts: float = 0.0
    agent: str = "main"


class RunStarted(_Event):
    type: Literal["run.started"] = "run.started"
    backend: str
    model: str
    session_id: str


class TurnStarted(_Event):
    """One model request. Numbered per agent.

    `attempt` > 1: the previous attempt at this turn ended without completing (a retried
    request). Its text is void: a consumer drops what it showed for the turn and starts over.
    """

    type: Literal["turn.started"] = "turn.started"
    turn: int
    model: str
    attempt: int = 1


class TextDelta(_Event):
    type: Literal["text.delta"] = "text.delta"
    text: str


class TurnCompleted(_Event):
    type: Literal["turn.completed"] = "turn.completed"
    turn: int
    stop_reason: str | None
    usage: Usage


class ToolCall(_Event):
    type: Literal["tool.call"] = "tool.call"
    call_id: str
    name: str
    input: dict[str, Any]
    permission: Literal["allow", "approved", "ask", "human_only", "deny"] = "allow"
    """Verdict of the permission gate: allow (by policy) and approved (by a person) run; ask,
    human_only and deny do not."""


class ToolResult(_Event):
    type: Literal["tool.result"] = "tool.result"
    call_id: str
    name: str
    output: str
    is_error: bool
    duration_ms: int


class ApprovalRequested(_Event):
    """A tool call that waits for a person. It has not run; the run stops after this turn's
    other calls and the next run answers it by `call_id`."""

    type: Literal["approval.requested"] = "approval.requested"
    call_id: str
    name: str
    input: dict[str, Any]
    permission: Literal["ask", "human_only"]
    reason: str


class SubagentStarted(_Event):
    type: Literal["subagent.started"] = "subagent.started"
    call_id: str
    name: str
    task: str
    permission: Literal["allow", "approved"] = "allow"
    """`approved` when a person approved this delegation (it was on an ask list)."""


class SubagentCompleted(_Event):
    type: Literal["subagent.completed"] = "subagent.completed"
    call_id: str
    name: str
    output: str
    is_error: bool
    duration_ms: int


class ContextCompacted(_Event):
    type: Literal["context.compacted"] = "context.compacted"
    pre_tokens: int | None = None


class ContextEdited(_Event):
    type: Literal["context.edited"] = "context.edited"
    cleared_tool_uses: int = 0
    cleared_input_tokens: int = 0


class RunCompleted(_Event):
    type: Literal["run.completed"] = "run.completed"
    session_id: str
    stop_reason: StopReason
    output: str
    turns: int
    usage: Usage
    duration_ms: int


class RunFailed(_Event):
    type: Literal["run.failed"] = "run.failed"
    code: str
    message: str


AgentEvent = Annotated[
    RunStarted
    | TurnStarted
    | TextDelta
    | TurnCompleted
    | ToolCall
    | ToolResult
    | ApprovalRequested
    | SubagentStarted
    | SubagentCompleted
    | ContextCompacted
    | ContextEdited
    | RunCompleted
    | RunFailed,
    Field(discriminator="type"),
]

TERMINAL_EVENTS = frozenset({"run.completed", "run.failed"})
