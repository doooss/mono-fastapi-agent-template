---
entity: module
name: agents
code: [apps/api/src/api/modules/agents, apps/api/migrations]
updated: 2026-12-07
refs: 261207_001_agent-web-app
---

# agents

> 에이전트 목록 · 실행(SSE) · 세션 목록 / 조회 / 삭제 · 실행 기록. 실행 내부와 이벤트 계약은 [flows/agent-run.md](../flows/agent-run.md).

## 표면 (API)

`Response` = 공통 성공 래퍼의 `data` ([공통 규약](../README.md#공통-규약)). 인증 없음 (템플릿).

| Method | Path | Request | Response (`data`) | Errors |
| --- | --- | --- | --- | --- |
| GET | `/v1/agents` | — | `AgentOut[]` (`name` · `description` · `model` · `tools` · `subagents` · `default_backend` · `backends`) | — |
| POST | `/v1/agents/{name}/runs` | `{input (1~20000자), session_id?, backend?: messages\|agent_sdk\|managed}` | **SSE** (래퍼 없음) — `AgentEvent` 스트림. 헤더 `x-session-id` · `x-run-id` | 404 `AGENT_NOT_FOUND` · `SESSION_NOT_FOUND` / 409 `SESSION_AGENT_MISMATCH` · `SESSION_BACKEND_MISMATCH` · `RUN_IN_PROGRESS` / 400 `BACKEND_NOT_AVAILABLE` · `BAD_REQUEST` |
| GET | `/v1/sessions` | query `page`, `limit`, `agent?` (최대 48자) | `Page[SessionOut]` (최근 활동순: `updated_at` · `created_at` · `id` desc) | 400 `BAD_REQUEST` |
| GET | `/v1/sessions/{session_id}` | — | `SessionOut` | 404 `SESSION_NOT_FOUND` |
| DELETE | `/v1/sessions/{session_id}` | — | `DeletedSessionOut` (`{id, deleted: true}`) | 404 `SESSION_NOT_FOUND` / 409 `RUN_IN_PROGRESS` |
| GET | `/v1/sessions/{session_id}/runs` | query `page`, `limit` | `Page[RunOut]` (최신순) | 404 `SESSION_NOT_FOUND` |
| GET | `/v1/runs/{run_id}` | — | `RunOut` | 404 `RUN_NOT_FOUND` |
| GET | `/v1/runs/{run_id}/events` | — | `RunEventOut[]` (`seq` · `type` · `agent` · `ts` · `payload`) — `text.delta` 제외, `seq` 순 | 404 `RUN_NOT_FOUND` |

`SessionOut` = `id` · `agent` · `backend` · `title` · `created_at` · `updated_at`.

`RunOut` = `id` · `session_id` · `status` (`running` · `completed` · `failed` · `cancelled`) · `prompt` · `output` · `stop_reason` · `error_code` · `turns` · `input_tokens` · `output_tokens` · `cache_read_tokens` · `cache_write_tokens` · `duration_ms` · `created_at` · `completed_at`.

## 흐름

1. `start` — `session_id` 가 있으면 확인(에이전트 · 백엔드 일치), 없으면 세션 생성(`title` = `input.strip()[:50] or input[:50]`, 백엔드 = 요청값 또는 `AGENT_BACKEND`). 백엔드가 이 앱에 없으면 400. `_insert_run` 에서 부모 세션 행을 잠근 뒤(`FOR UPDATE`, SQLite no-op) `running` run 삽입과 `agent_sessions.updated_at` 갱신을 한 트랜잭션으로 커밋한다.
2. 검증 오류는 스트림 시작 전 JSON 에러로 끝난다. 통과하면 SSE 시작 (`ping` 15초).
3. `stream` — `Runner.stream` 이벤트를 그대로 SSE 로 보내며 `text.delta` 외 이벤트를 모은다.
4. 끝나면(정상 · 실패 · 연결 끊김) 한 트랜잭션에서 `status == 'running'` 인 run 요약을 갱신하고, 실제 갱신된 경우에만(`rowcount > 0`) `agent_sessions.updated_at` 갱신 + 이벤트 기록을 수행한다. 연결이 끊겨도 기록은 취소되지 않는다 (shield).
5. `delete_session` — stale `running` run 을 먼저 정리(R3)한 뒤, 한 트랜잭션에서 세션 행을 잠그고 `running` run 이 없을 때만(`DELETE … WHERE NOT EXISTS`) 세션을 삭제한다. FK `ON DELETE CASCADE` 로 하위 `agent_runs` · `agent_run_events` 가 함께 삭제된다.

## 규칙 · 불변조건

- **R1** — 세션은 처음 백엔드에 고정된다 (state 가 백엔드별). 다른 `backend` 를 주면 409, 생략하면 세션 백엔드.
- **R2** — 세션당 `running` run 은 하나 — DB 부분 유니크 인덱스 `uq_agent_runs_running_session` (인스턴스 무관).
- **R3** — `running` run 이 `RUN_TIMEOUT_SECONDS` × 2 보다 오래됐으면 죽은 프로세스가 남긴 것으로 보고, 다음 실행 요청 또는 세션 삭제 요청 때 `failed` / `RUN_INTERRUPTED` 로 바꾼 뒤 진행한다.
- **R4** — run 종료 상태: `run.completed` → `completed` (+ 요약 · usage), `run.failed` → `failed` (+ `error_code`), 종료 이벤트 없이 끊김 → `cancelled` (`stop_reason` `cancelled`). 종료 기록은 아직 `running` 인 run 에만 쓴다(`rowcount > 0`) — R3 으로 이미 정리되었거나 삭제된 run 을 덮어쓰거나 고아 이벤트를 넣지 않는다.
- **R5** — 세션 state(`agent_sessions.state`)는 실행 성공 시에만 갱신된다. `updated_at` 은 run 삽입 성공 · state 저장 · run 종료 시 갱신되며, 409 충돌 요청으로는 바뀌지 않는다.
- **R6** — 실행 중(`running`, stale 아님)인 세션은 삭제할 수 없다(409 `RUN_IN_PROGRESS`). 삭제 시 `agent_runs` · `agent_run_events` 는 DB FK cascade 로 함께 제거된다.

## 예외 케이스

| 케이스 | 동작 | 근거 |
| --- | --- | --- |
| 실행 중인 세션에 또 요청 | 409 `RUN_IN_PROGRESS`, `updated_at` 불변 | `test_agent_runs.py::test_delete_session_rejects_active_run_and_allows_stale_run` |
| 남겨진 `running` run (2 × timeout 경과) | 정리 후 실행 / 삭제 200 | `test_a_running_run_blocks_its_session_until_it_goes_stale` · `test_delete_session_rejects_active_run_and_allows_stale_run` |
| 실행 중인 세션 삭제 요청 | 409 `RUN_IN_PROGRESS` | `test_delete_session_rejects_active_run_and_allows_stale_run` |
| 세션 삭제 시 하위 runs / events | DB FK cascade 로 전부 제거, `/v1/runs/{id}` 404 | `test_agents_and_sessions_support_listing_reading_and_cascading_delete` |
| 동시 세션 삭제 중 run 삽입 (`IntegrityError` FK 위반) | 세션 부재 확인 후 404 `SESSION_NOT_FOUND` | `service.py::_insert_run` |
| 백엔드 실패 | SSE `run.failed`, run `failed` + `error_code`, 같은 세션 재시도 가능 | `test_backend_failure_streams_run_failed_and_marks_the_run` |
| 빈 `input` · 정의 안 된 필드 | 400 `BAD_REQUEST`, `systemMessage` = 위반 배열 | `test_request_errors_use_the_error_envelope` |
| 세션의 백엔드와 다른 `backend` | 409 `SESSION_BACKEND_MISMATCH` | `test_session_continues_on_its_own_backend` |
| 앞뒤 공백이 있는 첫 `input` | 세션 `title` 은 공백 제거 후 앞 50자 (공백뿐이면 원문 앞 50자) | `test_agents_and_sessions_support_listing_reading_and_cascading_delete` |

## 알려진 한계

- 인증 · 세션 소유권 없음 — `session_id` 를 아는 누구나 이어 쓰고 기록을 읽거나 삭제한다. 실서비스는 인증 의존성을 라우터에 추가.
- 실행 = 요청 수명 ([ADR-0008](../../adr/0008-run-bound-to-request.md)) — 재접속 · 다른 인스턴스에서 이어 보기 없음. 프로세스가 죽으면 run 은 R3 까지 `running`.
- 이벤트는 실행 끝에 한 번에 기록 — 실행 중 프로세스가 죽으면 그 run 의 이벤트는 없다.
- 요청 제한 · 입력 크기 외 비용 제한 없음.

## 의존

- 주입: `app.state.agent_service` (`AgentRunService`), `Runner`, `SqlSessionStore`
- 외부: Anthropic API (백엔드별), DB (`fastapi_common.Database` — SQLite 연결별 `PRAGMA foreign_keys=ON`)
- 에이전트 정의: `registry.py` `build_agents(settings)` — 예시 `assistant` (+ 서브에이전트 `researcher`), 도구 없음

## 근거

- `apps/api/src/api/modules/agents/{router,service,models,schemas,registry}.py`
- `apps/api/migrations/versions/0001_agent_sessions_runs_events.py`
- `apps/api/tests/test_agent_runs.py`
