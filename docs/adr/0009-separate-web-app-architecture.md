# ADR-0009 — 독립 웹 앱(`apps/web`)과 FastAPI 서버(`apps/api`) 분리 구조

- **Status**: Accepted
- **Date**: 2026-12-07
- **Refs**: 261207_001_agent-web-app
- **Supersedes**: —

## Context

`mono-fastapi-agent-template` 에 에이전트 실행 · 세션 관리 · 실행 인스펙터 화면을 추가해야 한다.
이 템플릿은 데스크톱 앱(Electron / Tauri)보다 서버와 웹 페이지를 독립 프로세스 · 독립 컨테이너로 배포하는 웹 서비스 구조를 목표로 하며, 기존 Python 워크스페이스(`uv.lock` · `apps/api` · `packages/*`)의 단순성과 배포 독립성을 해치지 않아야 한다.

## Decision

- **`apps/web` = Vite + React + TypeScript + Tailwind CSS SPA (pnpm 독립 lockfile)**:
  - `[tool.uv.workspace]` 에서 `exclude = ["apps/web"]` 로 제외하고, `apps/web/pnpm-lock.yaml` 로 JS 의존성을 독립 관리한다.
  - 루트 `pyproject.toml` 의 `poe` 태스크(`dev`, `dev:web`, `check-types:web`, `lint:web`, `test:web`, `build:web`, `docker:build:web`)로 단일 진입점을 유지한다.
- **서버 ↔ 웹 연결은 두 가지 분리 배포 모드를 모두 지원**:
  - **동일 오리진 프록시**: 개발 시 Vite 프록시(`/v1` → `VITE_API_PROXY_TARGET`), 프로덕션 Docker(`docker/web.Dockerfile`, `nginxinc/nginx-unprivileged`)에서는 `API_UPSTREAM` 설정 시 `/v1/` 을 SSE 무버퍼링(`proxy_buffering off`, `proxy_ssl_server_name on`)으로 프록시.
  - **분리 오리진 직접 호출**: 빌드 시 `VITE_API_BASE_URL` 을 지정하면 `apps/web` 은 순수 정적 파일만 서빙하고 브라우저가 `apps/api` (`ALLOWED_ORIGINS` CORS 설정)로 직접 호출.
- **세션 관리 API 확장 + SQLite FK 활성화**:
  - 웹 사이드바를 위해 `GET /v1/sessions`, `GET /v1/sessions/{id}`, `DELETE /v1/sessions/{id}` 와 `GET /v1/agents` 의 `default_backend` · `backends` 를 추가한다.
  - `fastapi_common.Database` 가 SQLite 연결마다 `PRAGMA foreign_keys=ON` 을 켜 세션 삭제 시 `agent_runs` · `agent_run_events` cascade 를 보장한다.

## Alternatives

| 대안 | 기각 이유 |
| --- | --- |
| Electron / Tauri 데스크톱 앱 | 서버 + 웹 페이지 분리 배포 요구와 맞지 않고, 네이티브 빌드 · 배포 표면이 과도하다 |
| FastAPI 내부 정적 파일 / Jinja SSR 서빙 | API 와 웹의 배포 · 스케일 · 프런트엔드 빌드 주기가 묶인다 |
| Next.js (App Router) | FastAPI 가 이미 API · SSE · DB 백엔드를 담당하므로 별도 Node SSR 런타임이 중복된다 (nginx 정적 서빙이 더 가볍다) |
| 세션 목록 없이 클라이언트 `localStorage` 만 사용 | 기기/브라우저 간 세션 공유와 서버 DB 기록 삭제가 불가능하다 |

## Consequences

- **긍정**: `apps/api` 와 `apps/web` 이 독립 빌드 · 배포(`docker/api.Dockerfile`, `docker/web.Dockerfile`, `docker/compose.yml`) 가능하고, `uv run poe dev` 한 줄로 로컬 풀스택 개발이 동작한다.
- **부정**: 모노레포에 Python(`uv.lock`)과 JS(`apps/web/pnpm-lock.yaml`) 두 패키지 매니저가 공존하며 CI 에 `verify-web` job 이 추가된다.
- **후속**: 실서비스 전환 시 `apps/api` 와 `apps/web` 에 인증/세션 소유권을 함께 추가한다.
