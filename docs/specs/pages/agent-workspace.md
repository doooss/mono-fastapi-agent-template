---
entity: page
name: agent-workspace
route: /
screenshots: none
code: [apps/web/src, docker/web.Dockerfile, docker/web-entrypoint.sh]
updated: 2026-12-07
refs: 261207_001_agent-web-app
---

# agent-workspace (`apps/web`)

> FastAPI 서버(`apps/api`)와 분리된 독립 웹 SPA (Vite + React + TypeScript + Tailwind CSS). 세션 관리 · 실시간 SSE 에이전트 대화 · 도구/서브에이전트 실행 인스펙터를 제공한다.

## 표면 (화면 · 연동)

- **라우트**: `/` (선택적 `?session=<session_id>` 쿼리로 활성 세션 복원)
- **연동 API**:
  - `GET /v1/health` — 상단 API 상태 배지 (`API v<version>`, DB up/오프라인)
  - `GET /v1/agents` — 에이전트 목록 · 기본/가용 백엔드 선택기 · 빈 상태 에이전트 메타 카드
  - `GET /v1/sessions` · `GET /v1/sessions/{id}` · `DELETE /v1/sessions/{id}` — 좌측 세션 사이드바 (에이전트 필터 · 2단계 삭제 확인)
  - `POST /v1/agents/{name}/runs` — `fetch` 기반 POST SSE 스트리밍 (`x-session-id` · `x-run-id` 헤더 수신, `AbortController` 중단)
  - `GET /v1/sessions/{id}/runs` · `GET /v1/runs/{id}` · `GET /v1/runs/{id}/events` — 과거 대화 복원 및 인스펙터 이벤트 리플레이
- **서버 분리 구조**:
  - 개발: `apps/web` (`:5173`) 이 `/v1` 을 `VITE_API_PROXY_TARGET`(기본 `http://localhost:3000`)으로 프록시하거나 `VITE_API_BASE_URL` 로 직접 호출.
  - 프로덕션 Docker(`docker/web.Dockerfile`): `nginxinc/nginx-unprivileged:1.27-alpine` 정적 서빙 (`PORT` 기본 `8080`). `API_UPSTREAM` 설정 시 `/v1/` 을 SSE 무버퍼링(`proxy_buffering off`, `proxy_ssl_server_name on`, `proxy_read_timeout 3600s`)으로 리버스 프록시하고, 미설정 시 `VITE_API_BASE_URL` 분리 오리진 모드로 SPA 만 서빙한다.

## 흐름

1. 초기 마운트: `getHealth` · `listAgents` · `listSessions` 를 병렬 조회. URL `?session=` 이 있으면 `getSession` + `listSessionRuns` 로 복원 (없으면 쿼리 제거).
2. 프롬프트 전송: `streamAgentRun` 으로 SSE 시작. 응답 헤더(`x-session-id`, `x-run-id`)가 오면 URL 과 활성 실행 id 를 즉시 갱신하고, `agent === 'main'` 의 `text.delta` 만 메인 말풍선에 스트리밍한다 (`turn.started` 마다 메인 턴 버퍼 초기화, `run.completed` 시 최종 `output` 으로 확정).
3. 중단(Abort) / 조기 EOF: `AbortController.abort()` 시 `liveRun` 을 `cancelled` 로 표시하고, 서버의 R4a 정리 완료를 짧은 백오프로 `getRun` 폴링해 `running` 행으로 덮어쓰지 않고 재동기화한다. 터미널 이벤트 없이 스트림이 끊기면 `STREAM_INTERRUPTED` 실패 상태로 전환해 UI 교착을 막는다.
4. 인스펙터: 실시간 run 은 메모리 이벤트에서, 과거 run 은 `GET /v1/runs/{id}/events` 를 최초 1회 조회·캐시해 `buildRunInspection` 으로 턴 · 도구 호출 · 서브에이전트 위임(`main/<name>#<call_id>`) · 컨텍스트 이벤트 · 토큰 사용량 · 오류 사유 · 원본 이벤트 JSON 을 표시한다.

## 규칙 · 불변조건

- **R1** — 기존 세션 선택 시 에이전트 · 백엔드 선택기는 해당 세션 값으로 고정(disabled)된다. 현재 서버 목록에 없는 과거 세션의 에이전트/백엔드도 잠금 상태에서는 fallback `<option>` 으로 표시하고, '새 대화' 전환 시 서버 가용 기본값으로 복원한다.
- **R2** — `text.delta` 는 `agent === 'main'` 만 응답 말풍선에 반영해 서브에이전트 중간 출력이 섞이지 않게 하고, 이벤트 인스펙터 목록에는 서버 DB 와 동일하게 `text.delta` 를 제외한다.
- **R3** — 세션 전환 / 새 대화 클릭 시 진행 중 스트림을 abort 하고 `sessionLoadSeqRef` 로 이전 요청·초기 `?session=` 복원의 지연 응답이 새 화면 상태를 덮어쓰지 않게 차단한다. 스트림 종료 후 재동기화(`reconciling`) 중에는 중복 전송을 막는다.
- **R4** — 실패 · 중단 run 의 DB 요약 토큰/턴이 0 이어도 완료된 `turn.completed` 이벤트가 있으면 누적 턴 · 토큰을 인스펙터 요약에 반영한다. 터미널 이벤트(`run.completed` · `run.failed`)까지 수신한 실행만 메모리 이벤트 캐시에 저장해, 조기 끊김 실행은 서버 DB 리플레이로 채운다.
- **R5** — 마크다운은 `react-markdown` + `remark-gfm` 으로 raw HTML 없이 렌더링하며, 링크는 `https:` / `http:` / `mailto:` / `/` / `#` 만 허용한다.
- **R6** — `docker/web-entrypoint.sh` 는 `PORT` 숫자 검증과 `API_UPSTREAM` 오리진 허용 문자 집합(`http(s)://` + `^[]A-Za-z0-9._:[-]+$`, 경로 · 쿼리 · `#` · `$` · 공백 · `;` · `{}` 금지) 검증 후 nginx 설정을 생성한다.

## 예외 케이스

| 케이스 | 동작 | 근거 |
| --- | --- | --- |
| 스트림 중단(Abort) 직후 서버가 R4a 정리 중인 상태 | `getRun` 백오프 폴링 후 아직 `running` 이면 `cancelled` `liveRun` 유지 (영구 스피너 방지) | `apps/web/src/App.tsx` |
| 스트림 시작 전 400 / 409 / 네트워크 오류 | `selectedRunId` 를 이전 값으로 복원해 `GET /v1/runs/pending/events` 404 가 실제 오류를 덮지 않음 | `apps/web/src/App.tsx` |
| 터미널 이벤트 없는 스트림 조기 EOF · 도중 네트워크 오류 | `liveRun` 을 `failed` (`STREAM_INTERRUPTED`) 로 유지해 부분 출력 보존 · 전송 교착 방지 · 빈 이벤트 조기 캐시 차단 | `apps/web/src/App.tsx` |
| 스트리밍 중 과거 run 인스펙터 조회 또는 타 탭 `running` run 조회 | `liveRunId` 원시값 의존성으로 `text.delta` 중 중복 조회 방지, `running` run 의 빈 `[]` 응답은 캐시하지 않음 | `apps/web/src/App.tsx` |
| 1턴 이상 완료 후 `run.failed` / `cancelled` | `buildRunInspection` 이 `turn.completed` 합계를 요약에 반영하고 오류 사유 표시 | `apps/web/src/tests/timeline.test.ts` |
| 현재 서버에 없는 에이전트/백엔드의 과거 세션 | `HeaderBar` 가 fallback `<option>` 으로 실제 세션 값 표시 | `apps/web/src/components/HeaderBar.tsx` |
| 멀티바이트 UTF-8 · CRLF · `: ping` 이 청크 경계에 걸림 | `parseSseStream` 이 안전하게 재조립 | `apps/web/src/tests/sse.test.ts` |
| `API_UPSTREAM` 에 경로 포함 또는 HTTPS 업스트림 | 경로 포함 시 기동 실패로 경로 파손 방지, HTTPS 는 `proxy_ssl_server_name on` 으로 SNI 전달 | `docker/web-entrypoint.sh` |

## 알려진 한계

- 세션 목록은 최초 50건, 세션 내 run 목록은 최근 100건까지 한 번에 불러온다 (추가 페이지네이션 UI 미구현).
- 인증 UI 없음 (`apps/api` 템플릿과 동일).
- 스크린샷 자동 캡처(`spec:shots`) 파이프라인은 미포함 (`screenshots: none`).

## 의존

- 백엔드 API: `apps/api` (`/v1/*`), [modules/agents.md](../modules/agents.md), [flows/agent-run.md](../flows/agent-run.md)
- 외부 패키지: `react`, `react-dom`, `react-markdown`, `remark-gfm`, `lucide-react`, `tailwindcss`, `vite`, `vitest`

## 근거

- `apps/web/src/{App,main,index.css,vite-env.d.ts}`
- `apps/web/src/lib/{api,sse,timeline,format,types}.ts`
- `apps/web/src/components/{HeaderBar,SessionSidebar,ChatTimeline,ExecutionInspector,Composer,MarkdownContent}.tsx`
- `apps/web/src/tests/{api,sse,timeline}.test.ts`
- `docker/{web.Dockerfile,web-entrypoint.sh,compose.yml}`
