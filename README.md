# mono-fastapi-agent-template

FastAPI 에이전트 백엔드 모노레포 템플릿. uv workspace · Python 3.14 · SQLAlchemy 2 + Alembic · pydantic 2 · 커밋 단위 CI · [pstack](.claude/rules/pstack.md) 작업 방식.

에이전트 하나를 **세 백엔드 중 무엇으로 돌려도 같은 출력**을 낸다:

| 백엔드 | 루프가 도는 곳 | `AGENT_BACKEND` |
| --- | --- | --- |
| Messages API | 이 프로세스 | `messages` |
| Claude Agent SDK | 번들 Claude Code CLI (내장 도구 · 설정 끔) | `agent_sdk` |
| Claude Managed Agents | Anthropic 서버 세션 | `managed` |

context(같은 system prompt · 도구 정의 · 결과 자르기) · 관측(이벤트에서 만든 로그 · OTel span · 합계) · 루프(`max_turns` · 실행 timeout) · 도구(실행기 하나) 가 백엔드와 무관하다 → 이벤트 계약 [events.py](packages/agent-core/src/agent_core/events.py).

## 시작

요구: [uv](https://docs.astral.sh/uv/) (Python 3.14 은 uv 가 설치), 웹 앱용 Node ≥22 + pnpm 11.

```bash
uv sync
uv run poe web:install
cp apps/api/.env.example apps/api/.env.local     # ANTHROPIC_API_KEY 채우기
uv run poe dev                                   # API(:3000) + Web(:5173) 동시 실행
# 또는 각각 따로:
#   uv run poe dev:api                           # http://localhost:3000/v1
#   uv run poe dev:web                           # http://localhost:5173
```

| 주소 | 내용 |
| --- | --- |
| http://localhost:5173 | 에이전트 웹 화면 (`apps/web`, 개발 시 `/v1` → `:3000` 프록시) |
| http://localhost:3000/v1/health | 헬스체크 (DB ping) |
| http://localhost:3000/v1/agents | 에이전트 목록 (지원 백엔드 포함) |
| http://localhost:3000/v1/sessions | 세션 목록 · 조회 · 삭제 |
| http://localhost:3000/v1/audit | 도구 호출 감사 기록 — 무엇을 어떤 판정으로 실행했는지(인자 · 결과는 가린 요약, 세션을 지워도 남음 · 보존 기간과 접근 권한은 배포하는 쪽이 정한다) |
| http://localhost:3000/api · `/docs` | Swagger · ReDoc (basic auth `DOCS_USER` / `DOCS_PASSWORD`) |

```bash
curl -N http://localhost:3000/v1/agents/assistant/runs \
  -H 'content-type: application/json' \
  -d '{"input": "안녕", "backend": "messages"}'
# event: run.started / turn.started / text.delta … / run.completed (SSE)
# 응답 헤더 x-session-id 를 다음 요청 body 의 session_id 로 → 대화 이어짐
```

## 구조

```
apps/api/                    FastAPI 앱 — src/api/{main,settings}.py · modules/{agents,health} · migrations/ · tests/
apps/web/                    독립 웹 UI (Vite + React + TS + Tailwind CSS) — 채팅 · 세션 · 실행 인스펙터
packages/agent-core/         agent_core — 이벤트 계약 · Runner · 도구 · 관측 · backends/{messages,agent_sdk,managed} · testing
packages/fastapi-common/     fastapi_common — settings · 로그 · request id · 응답 / 에러 envelope · DB · 문서
docker/                      api.Dockerfile · web.Dockerfile · compose.yml (분리 컨테이너 배포)
docs/ci-cd.md                CI · 릴리스 · 배포
.github/                     CI · PR 자동화 · 릴리스 · 배포
.claude/                     에이전트 규칙 · pstack 플러그인 설정 (AGENTS.md 가 인덱스)
```

## 명령 (`uv run poe <task>`)

| 명령 | 역할 |
| --- | --- |
| `dev` · `dev:api` · `dev:web` · `start:api` | 전체 동시 실행 · API 개발 서버 · Web 개발 서버 · API production 실행 |
| `web:install` · `build:web` | `apps/web` 의존성 설치 · 프로덕션 번들 빌드 |
| `check-types` · `lint` · `test` · `test:e2e` | Python 검사 (CI 동일) — mypy strict · ruff · unit · HTTP + SQLite |
| `check-types:web` · `lint:web` · `test:web` | Web 검사 (CI 동일) — tsc · eslint · vitest |
| `lint:fix` · `format` | Python 자동 수정 |
| `db:upgrade` · `db:revision "<msg>"` | 마이그레이션 적용 · 모델에서 새 리비전 |
| `docker:build` · `docker:build:web` | 로컬 이미지 (`api:local` · `web:local`) |

## 에이전트 만들기

에이전트 = `AgentSpec` ([registry.py](apps/api/src/api/modules/agents/registry.py)). 템플릿은 도구를 싣지 않는다.

```python
class LookupInput(ToolInput):
    order_id: str = Field(description="Order id, e.g. ORD-123")

@tool(risk=Risk.READ)                 # 부작용 선언 — 없으면 승인 없이는 돌지 않는다
async def lookup_order(args: LookupInput) -> str:
    """Look up an order's status."""
    return await orders.status(args.order_id)

support = AgentSpec(
    name="support",
    description="Answers order questions.",
    model=settings.AGENT_MODEL,
    instructions=(ROLE, STYLE),
    tools=(lookup_order,),
    subagents=(researcher,),          # 부모에게 delegate_to_researcher 도구로 보인다
    loop=LoopPolicy(max_turns=15),
    context=ContextPolicy(tool_result_max_chars=10_000),
)
```

승인이 필요한 도구 호출(선언하지 않은 위험, `persistent=True`, 정책의 `ask`)이 나오면 run 이 `stop_reason: "approval_required"` 로 멈춘다. 웹 UI 는 입력창 위에 호출 이름과 인자를 보여 주고, 답은 같은 엔드포인트로 보낸다.

```http
POST /v1/agents/assistant/runs
{"session_id": "...", "approvals": {"<call_id>": "approve"}}
```

규칙 → [.claude/rules/agent.md](.claude/rules/agent.md).

## 작업 방식 — pstack

[pstack](https://github.com/cursor/plugins/tree/main/pstack) (Claude Code · Cursor 플러그인). 저장소를 열면 [.claude/settings.json](.claude/settings.json) 이 `pstack@cursor-plugins` 설치를 제안한다 (Cursor `/add-plugin pstack`).

```
/pstack:poteto-mode → 구현 → 실제 산출물로 확인 (uv run poe … · dev:api) → /pstack:interrogate (새 컨텍스트 리뷰) → 커밋 · PR
```

작업 추적 파일 · 사양 문서 · ADR 은 두지 않는다. 코드 + 테스트가 사양, 변경 이유는 커밋 메시지 · PR. 상세: [pstack 규칙](.claude/rules/pstack.md).

## 커밋 / CI

Conventional Commits, 본문 = 왜 ([commit-pr](.claude/rules/commit-pr.md)). CI 가 커밋마다 형식을 감사한다. 릴리스 태깅 · Docker 배포는 저장소 변수로 켜는 선택 기능 → [docs/ci-cd.md](docs/ci-cd.md).

## 환경 변수

`apps/api/.env.example` 참고. production 은 `ALLOWED_ORIGINS` 명시(`*` 불가), 배포 환경은 `DOCS_PASSWORD` 기본값 교체 필수 — 아니면 부팅 실패. `ANTHROPIC_API_KEY` 는 `.env.<APP_ENV>` 에서 읽어 세 백엔드에 넘긴다.
