from datetime import datetime
from typing import Annotated, Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from api.settings import BackendName


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    input: str | None = Field(default=None, min_length=1, max_length=20_000)
    """New message. Without it the run only answers `approvals` and continues."""
    session_id: str | None = Field(default=None, max_length=32)
    backend: BackendName | None = None
    """Defaults to AGENT_BACKEND. A session keeps the backend it started with."""
    approvals: (
        dict[
            Annotated[str, StringConstraints(min_length=1, max_length=128)],
            Literal["approve", "deny"],
        ]
        | None
    ) = Field(default=None, max_length=100)
    """Answers to the tool calls the session's last run stopped at (`approval.requested`), by
    call id. A call left out is declined."""

    @model_validator(mode="after")
    def _input_or_approvals(self) -> Self:
        if self.input is None and not self.approvals:
            raise ValueError("input or approvals is required")
        if self.approvals and not self.session_id:
            raise ValueError("approvals answer an existing session: session_id is required")
        return self


class AgentOut(BaseModel):
    name: str
    description: str
    model: str
    tools: list[str]
    subagents: list[str]
    default_backend: str
    backends: list[str]


class SessionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    agent: str
    backend: str
    title: str
    created_at: datetime
    updated_at: datetime


class DeletedSessionOut(BaseModel):
    id: str
    deleted: bool = True


class RunOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    session_id: str
    status: str
    prompt: str
    output: str | None
    stop_reason: str | None
    error_code: str | None
    turns: int
    input_tokens: int | None
    output_tokens: int | None
    cache_read_tokens: int | None
    cache_write_tokens: int | None
    usage_partial: bool
    duration_ms: int | None
    created_at: datetime
    completed_at: datetime | None


class RunEventOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    seq: int
    type: str
    agent: str
    ts: float
    payload: dict[str, Any]


class AuditOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    session_id: str
    run_id: str
    agent: str
    call_id: str
    tool: str
    permission: str
    status: str
    args: dict[str, Any]
    result_preview: str
    duration_ms: int | None
    ts: float
