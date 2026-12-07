---
id: 261207_001_agent-web-app
date: 2026-12-07
completed-at: 2026-12-07
task: agent-web-app
epic: misc
status: done
related-code:
  - apps/api/src/api/modules/agents
  - packages/fastapi-common/src/fastapi_common/db.py
  - apps/web/src
  - docker/web.Dockerfile
  - docker/web-entrypoint.sh
spec:
  - docs/specs/modules/agents.md
  - docs/specs/packages/fastapi-common.md
  - docs/specs/pages/agent-workspace.md
  - docs/specs/flows/agent-run.md
adr: 0009
review: passed (2026-12-07, rounds 3)
---

# 에이전트 웹 화면(apps/web) + 세션 API 분리 구성

## 최종 사양

- `apps/api`: 세션 목록(`GET /v1/sessions`), 단건 조회(`GET /v1/sessions/{session_id}`), 원자적 삭제(`DELETE /v1/sessions/{session_id}`, 실행 중 409 · stale 정리 · FK cascade)와 `GET /v1/agents` 의 `default_backend` · `backends` 필드를 추가했다. 상세 → [modules/agents.md](../../../docs/specs/modules/agents.md).
- `packages/fastapi-common`: `Database` 가 SQLite 연결마다 `PRAGMA foreign_keys=ON` 을 적용해 세션 삭제 시 하위 runs · events cascade 를 보장한다. 상세 → [packages/fastapi-common.md](../../../docs/specs/packages/fastapi-common.md).
- `apps/web`: FastAPI 서버와 분리된 Vite + React + TypeScript + Tailwind CSS 독립 웹 SPA 를 추가했다. 세션 사이드바, 에이전트/백엔드 선택기(세션 고정), 실시간 SSE 스트리밍 + 중단, 도구/서브에이전트/턴/토큰 실행 인스펙터를 제공한다. 상세 → [pages/agent-workspace.md](../../../docs/specs/pages/agent-workspace.md).
- 모노레포 · Docker · CI: `pyproject.toml`(`uv` exclude · `poe dev`/`dev:web`/`*:web`), `docker/web.Dockerfile` · `docker/web-entrypoint.sh` · `docker/compose.yml`, `.github/workflows/ci.yml`(`verify-web`) · `_deploy.yml` · `commit-audit.mjs` · `release.mjs` 를 통합했다.

## 예외 케이스

| # | 케이스 | 판정 | 처리 · 근거 |
| --- | --- | --- | --- |
| 1 | Abort 직후 서버 R4a 정리 전 재조회로 `running` 스피너 고착 | 수용 | `getRun` 백오프 폴링 후 아직 `running` 이면 `cancelled` `liveRun` 유지 (`apps/web/src/App.tsx`) |
| 2 | 스트림 시작 전 오류 시 `selectedRunId='pending'` 잔류로 404 오탐 | 수용 | `'pending'` 조회 차단 및 헤더 수신 전 실패 시 이전 `selectedRunId` 복원 (`apps/web/src/App.tsx`) |
| 3 | 터미널 이벤트 없는 조기 EOF · 도중 네트워크 오류 시 교착 · UI 소실 | 수용 | `STREAM_INTERRUPTED` 실패 상태로 전환 · 부분 출력 보존 · 불완전 이벤트 캐시 차단 (`apps/web/src/App.tsx`) |
| 4 | `delete_session` ↔ `start`/`_insert_run` 동시성 레이스 · FK 오분류 · 409 시 `updated_at` 변경 | 수용 | `FOR UPDATE` + `DELETE ... WHERE NOT EXISTS` + 세션 부재 404 판별 + run 삽입 성공 시에만 `updated_at` 갱신 (`apps/api/src/api/modules/agents/service.py`, `test_agent_runs.py`) |
| 5 | `API_UPSTREAM` HTTPS SNI 누락 및 경로/특수문자 인젝션 | 수용 | `proxy_ssl_server_name on` 추가 및 POSIX ERE(`^[]A-Za-z0-9._:[-]+$`) 오리진 화이트리스트 검증 (`docker/web-entrypoint.sh`) |
| 6 | 실패/중단 run 인스펙터 0토큰 표시 · 오류 사유 소실 · 상태 불일치 | 수용 | `buildRunInspection` 누적 턴/토큰 폴백 · `fallback.status` · 인스펙터/타임라인 오류 사유 렌더링 (`apps/web/src/lib/timeline.ts`, `timeline.test.ts`) |
| 7 | 과거 불가용 에이전트/백엔드 세션 표시 및 '새 대화' 전환 시 잔류 | 수용 | 잠금 세션만 fallback `<option>` 표시, '새 대화' 시 서버 기본값 복원 (`HeaderBar.tsx`, `App.tsx`) |
| 8 | 재동기화 중 중복 전송 · `listRunEvents` `text.delta` 폭주 · `running` run 빈 캐시 · `refreshSessions` 필터 클로저 | 수용 | `reconciling` 잠금 · `liveRunId` 원시값 의존성 · `running` 빈 응답 미캐시 · `sessionsLoadSeqRef` + `agentFilterRef` 적용 (`apps/web/src/App.tsx`) |
| 9 | 언어 태그 없는 1줄 fenced code block 깨짐 | 수용 | 개행 제거 전 판정 및 `/language-([^\s]+)/` 매칭 (`MarkdownContent.tsx`) |
| 10 | 현재 사양 드리프트 (`agents.md`, `fastapi-common.md`, `agent-workspace.md`) | 수용 | 3개 사양 문서 갱신 · 인덱스 등록 (`docs/specs/`) |

## 결정

- [ADR-0009](../../../docs/adr/0009-separate-web-app-architecture.md) — 데스크톱 앱이나 FastAPI SSR 대신 `apps/web`(Vite + React + TS + Tailwind + nginx)과 `apps/api` 를 독립 프로세스 · 컨테이너로 분리하고 동일 오리진 프록시와 분리 오리진 호출을 모두 지원한다.

## 검증

- `uv sync --locked` — 통과 (71 packages resolved)
- `uv run poe check-types && uv run poe lint` — 통과 (mypy 39 files 0 issues, ruff check + format clean)
- `uv run poe test && uv run poe test:e2e` — 통과 (unit 17 passed, e2e 13 passed)
- `uv run poe check-types:web && uv run poe lint:web && uv run poe test:web && uv run poe build:web` — 통과 (tsc/eslint 0 errors, vitest 8 passed, vite build OK)
- `node --test ".github/scripts/*.test.mjs" "scripts/*.test.mjs"` — 통과 (101 passed, 0 failed)
- `sh -n docker/web-entrypoint.sh` + 생성 설정/화이트리스트 검증 — 통과
- 분리 서버 라이브 스모크 (`apps/api :3101` + `apps/web :5179` `/v1` 프록시) — 통과 (`/`, `/v1/health`, `/v1/agents`, `/v1/sessions`)
