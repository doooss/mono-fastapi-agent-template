import logging
from collections.abc import AsyncIterator, Mapping
from datetime import timedelta
from typing import Any

import anyio
from sqlalchemy import delete, exists, func, select, update
from sqlalchemy.exc import IntegrityError

from agent_core import (
    TERMINAL_EVENTS,
    AgentEvent,
    AgentSpec,
    AuditRecord,
    RunCompleted,
    RunFailed,
    Runner,
    SessionState,
    TextDelta,
    audit_records,
    pending_call_ids,
)
from agent_core import (
    audit_text_field as text_field,
)
from api.modules.agents.models import AgentRun, AgentRunEvent, AgentSession, AgentToolAudit
from api.modules.agents.schemas import RunRequest
from fastapi_common import AppError, Database, Page, PageQuery, utcnow

logger = logging.getLogger(__name__)
_ENVELOPE = {"run_id", "seq", "ts", "agent", "type"}


class SqlSessionStore:
    """agent_core SessionStore on `agent_sessions.state`."""

    def __init__(self, db: Database) -> None:
        self._db = db

    async def load_state(self, session_id: str) -> SessionState | None:
        async with self._db.sessions() as session:
            row = await session.get(AgentSession, session_id)
            return row.state if row else None

    async def save_state(self, session_id: str, state: SessionState | None) -> None:
        async with self._db.sessions() as session, session.begin():
            await session.execute(
                update(AgentSession)
                .where(AgentSession.id == session_id)
                .values(state=state, updated_at=utcnow())
            )


class AgentRunService:
    def __init__(
        self,
        db: Database,
        runner: Runner,
        agents: Mapping[str, AgentSpec],
        default_backend: str,
    ) -> None:
        self._db = db
        self._runner = runner
        self.agents = dict(agents)
        self.default_backend = default_backend

    @property
    def available_backends(self) -> list[str]:
        return self._runner.backend_names

    def get_spec(self, name: str) -> AgentSpec:
        spec = self.agents.get(name)
        if spec is None:
            raise AppError(404, "AGENT_NOT_FOUND", "에이전트를 찾을 수 없습니다.", f"agent: {name}")
        return spec

    async def start(self, spec: AgentSpec, request: RunRequest) -> tuple[str, str, str]:
        """Create or check the session, then a running run -> (session_id, run_id, backend)."""
        async with self._db.sessions() as session:
            if request.session_id:
                row = await session.get(AgentSession, request.session_id)
                if row is None:
                    raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
                if row.agent != spec.name:
                    raise AppError(409, "SESSION_AGENT_MISMATCH", "다른 에이전트의 세션입니다.")
                if request.backend and request.backend != row.backend:
                    raise AppError(
                        409,
                        "SESSION_BACKEND_MISMATCH",
                        f"이 세션은 {row.backend} 백엔드로 시작되었습니다.",
                    )
                backend = row.backend
                session_id = row.id
                if request.approvals:
                    # Match by call id only: an answer to a call the session is not waiting on
                    # (stale card, another tab answered first) must not approve anything. The
                    # Runner checks again against the state it loads, closing the race here.
                    waiting = set(pending_call_ids(row.state))
                    if not waiting or not set(request.approvals) <= waiting:
                        raise AppError(
                            409,
                            "APPROVAL_MISMATCH",
                            "승인을 기다리는 도구 호출과 맞지 않습니다. 다시 불러온 뒤 시도하세요.",
                        )
            else:
                backend = request.backend or self.default_backend
                session_id = ""
            if backend not in self._runner.backend_names:
                raise AppError(
                    400, "BACKEND_NOT_AVAILABLE", "사용할 수 없는 백엔드입니다.", backend
                )
            if not session_id:
                text = request.input or ""
                title = text.strip()[:50] or text[:50]
                row = AgentSession(agent=spec.name, backend=backend, title=title)
                session.add(row)
                await session.commit()
                session_id = row.id
        return session_id, await self._insert_run(session_id, request.input or ""), backend

    async def _insert_run(self, session_id: str, prompt: str) -> str:
        for attempt in range(2):
            async with self._db.sessions() as session:
                # Lock parent session row (FOR UPDATE on Postgres, no-op on SQLite) so a concurrent
                # delete_session cannot race with inserting a new running run.
                parent = await session.scalar(
                    select(AgentSession).where(AgentSession.id == session_id).with_for_update()
                )
                if parent is None:
                    raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
                run = AgentRun(session_id=session_id, status="running", prompt=prompt)
                session.add(run)
                parent.updated_at = utcnow()
                try:
                    await session.commit()
                    return run.id
                except IntegrityError:
                    await session.rollback()
            # Distinguish FK failure (concurrent session delete) from running-run unique conflict.
            async with self._db.sessions() as session:
                if await session.get(AgentSession, session_id) is None:
                    raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
            if attempt == 0 and await self._reap_stale_run(session_id):
                continue
            break
        raise AppError(409, "RUN_IN_PROGRESS", "이 세션에서 이미 실행 중인 요청이 있습니다.")

    async def _reap_stale_run(self, session_id: str) -> bool:
        """Fail a `running` run its process can no longer own (older than 2x the run timeout)."""
        timeout = self._runner.run_timeout_s
        if timeout is None:
            return False
        cutoff = utcnow() - timedelta(seconds=timeout * 2)
        async with self._db.sessions() as session, session.begin():
            result = await session.execute(
                update(AgentRun)
                .where(
                    AgentRun.session_id == session_id,
                    AgentRun.status == "running",
                    AgentRun.created_at < cutoff,
                )
                .values(
                    status="failed",
                    error_code="RUN_INTERRUPTED",
                    completed_at=utcnow(),
                    updated_at=utcnow(),
                )
            )
            return bool(getattr(result, "rowcount", 0))

    async def stream(
        self,
        *,
        spec: AgentSpec,
        session_id: str,
        run_id: str,
        backend: str,
        prompt: str | None,
        approvals: Mapping[str, bool] | None = None,
    ) -> AsyncIterator[AgentEvent]:
        final: AgentEvent | None = None
        recorded: list[AgentRunEvent] = []
        seen: list[AgentEvent] = []
        try:
            async for event in self._runner.stream(
                spec=spec,
                prompt=prompt,
                backend=backend,
                session_id=session_id,
                run_id=run_id,
                approvals=approvals,
            ):
                if not isinstance(event, TextDelta):
                    seen.append(event)
                    recorded.append(
                        AgentRunEvent(
                            run_id=run_id,
                            seq=event.seq,
                            type=event.type,
                            agent=event.agent,
                            ts=event.ts,
                            payload=event.model_dump(mode="json", exclude=_ENVELOPE),
                        )
                    )
                if event.type in TERMINAL_EVENTS:
                    final = event
                yield event
        finally:
            # Runs on client disconnect too; shield so the cancelled stream still records the run.
            with anyio.CancelScope(shield=True):
                audit = _audit(session_id, run_id, seen)
                await self._finish(session_id, run_id, final, recorded, audit)

    async def _finish(
        self,
        session_id: str,
        run_id: str,
        final: AgentEvent | None,
        recorded: list[AgentRunEvent],
        audit: list[AgentToolAudit],
    ) -> None:
        now = utcnow()
        values: dict[str, Any] = {"completed_at": now, "updated_at": now}
        match final:
            case RunCompleted():
                values |= {
                    "status": "completed",
                    "stop_reason": final.stop_reason,
                    "output": final.output,
                    "turns": final.turns,
                    "duration_ms": final.duration_ms,
                    "input_tokens": final.usage.input_tokens,
                    "output_tokens": final.usage.output_tokens,
                    "cache_read_tokens": final.usage.cache_read_tokens,
                    "cache_write_tokens": final.usage.cache_write_tokens,
                    "usage_partial": final.usage.partial,
                }
            case RunFailed():
                values |= {"status": "failed", "error_code": final.code}
            case _:
                values |= {"status": "cancelled", "stop_reason": "cancelled"}
        async with self._db.sessions() as session, session.begin():
            result = await session.execute(
                update(AgentRun)
                .where(AgentRun.id == run_id, AgentRun.status == "running")
                .values(**values)
            )
            if getattr(result, "rowcount", 0):
                await session.execute(
                    update(AgentSession).where(AgentSession.id == session_id).values(updated_at=now)
                )
                session.add_all(recorded)
            # Even for a run that was reaped meanwhile: its tools still ran. In a savepoint: a
            # row the database rejects must not undo finishing the run.
            if audit:
                await session.flush()  # the run's own rows fail here, outside the guard
                try:
                    async with session.begin_nested():
                        session.add_all(audit)
                except Exception:
                    logger.exception("audit rows not written", extra={"run_id": run_id})

    async def list_sessions(
        self, query: PageQuery, *, agent: str | None = None
    ) -> Page[AgentSession]:
        async with self._db.sessions() as session:
            stmt = select(AgentSession)
            count_stmt = select(func.count()).select_from(AgentSession)
            if agent:
                stmt = stmt.where(AgentSession.agent == agent)
                count_stmt = count_stmt.where(AgentSession.agent == agent)
            total = await session.scalar(count_stmt)
            rows = await session.scalars(
                stmt.order_by(
                    AgentSession.updated_at.desc(),
                    AgentSession.created_at.desc(),
                    AgentSession.id.desc(),
                )
                .offset(query.offset)
                .limit(query.limit)
            )
            return Page.build(list(rows), total or 0, query)

    async def get_session(self, session_id: str) -> AgentSession:
        async with self._db.sessions() as session:
            row = await session.get(AgentSession, session_id)
            if row is None:
                raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
            return row

    async def delete_session(self, session_id: str) -> None:
        await self._reap_stale_run(session_id)
        async with self._db.sessions() as session, session.begin():
            # Lock the session row (Postgres FOR UPDATE) and delete atomically only when no
            # running run exists, avoiding TOCTOU races with concurrent `_insert_run`.
            locked = await session.scalar(
                select(AgentSession.id).where(AgentSession.id == session_id).with_for_update()
            )
            if locked is None:
                raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
            has_running = exists(
                select(1).where(
                    AgentRun.session_id == AgentSession.id,
                    AgentRun.status == "running",
                )
            )
            result = await session.execute(
                delete(AgentSession).where(AgentSession.id == session_id, ~has_running)
            )
            if not getattr(result, "rowcount", 0):
                if await session.get(AgentSession, session_id) is None:
                    raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
                raise AppError(
                    409,
                    "RUN_IN_PROGRESS",
                    "실행 중인 요청이 있어 세션을 삭제할 수 없습니다.",
                )

    async def get_run(self, run_id: str) -> AgentRun:
        async with self._db.sessions() as session:
            run = await session.get(AgentRun, run_id)
            if run is None:
                raise AppError(404, "RUN_NOT_FOUND", "실행 기록을 찾을 수 없습니다.")
            return run

    async def list_runs(self, session_id: str, query: PageQuery) -> Page[AgentRun]:
        async with self._db.sessions() as session:
            if await session.get(AgentSession, session_id) is None:
                raise AppError(404, "SESSION_NOT_FOUND", "세션을 찾을 수 없습니다.")
            where = AgentRun.session_id == session_id
            total = await session.scalar(select(func.count()).select_from(AgentRun).where(where))
            rows = await session.scalars(
                select(AgentRun)
                .where(where)
                .order_by(AgentRun.created_at.desc())
                .offset(query.offset)
                .limit(query.limit)
            )
            return Page.build(list(rows), total or 0, query)

    async def list_audit(
        self, query: PageQuery, *, session_id: str | None = None, tool: str | None = None
    ) -> Page[AgentToolAudit]:
        """Newest first. Kept after the session is deleted."""
        async with self._db.sessions() as session:
            where = []
            if session_id:
                where.append(AgentToolAudit.session_id == session_id)
            if tool:
                where.append(AgentToolAudit.tool == tool)
            total = await session.scalar(
                select(func.count()).select_from(AgentToolAudit).where(*where)
            )
            rows = await session.scalars(
                select(AgentToolAudit)
                .where(*where)
                .order_by(AgentToolAudit.ts.desc(), AgentToolAudit.id.desc())
                .offset(query.offset)
                .limit(query.limit)
            )
            return Page.build(list(rows), total or 0, query)

    async def list_events(self, run_id: str) -> list[AgentRunEvent]:
        await self.get_run(run_id)
        async with self._db.sessions() as session:
            rows = await session.scalars(
                select(AgentRunEvent)
                .where(AgentRunEvent.run_id == run_id)
                .order_by(AgentRunEvent.seq)
            )
            return list(rows)


def _audit(session_id: str, run_id: str, events: list[AgentEvent]) -> list[AgentToolAudit]:
    """Audit rows for a run. Never in the way of finishing it: a failure here is logged."""
    try:
        return _audit_rows(session_id, run_id, audit_records(events))
    except Exception:
        logger.exception("audit rows not built", extra={"run_id": run_id})
        return []


def _audit_rows(session_id: str, run_id: str, records: list[AuditRecord]) -> list[AgentToolAudit]:
    return [
        AgentToolAudit(
            session_id=session_id,
            run_id=run_id,
            **(
                vars(record)
                | {
                    # The model picks names and ids: keep the columns' bounds and encoding.
                    "tool": text_field(record.tool, 64),
                    "call_id": text_field(record.call_id, 128),
                    "agent": text_field(record.agent, 4096),
                }
            ),
        )
        for record in records
    ]
