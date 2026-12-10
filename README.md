# mono-fastapi-agent-template

FastAPI 에이전트 백엔드 모노레포 템플릿. uv workspace · Python 3.14 · SQLAlchemy 2 + Alembic · pydantic 2.

에이전트 하나를 세 백엔드 중 무엇으로 돌려도 같은 이벤트를 낸다 ([events.py](packages/agent-core/src/agent_core/events.py)).

| 백엔드 | 루프가 도는 곳 | `AGENT_BACKEND` |
| --- | --- | --- |
| Messages API | 이 프로세스 | `messages` |
| Claude Agent SDK | 번들 Claude Code CLI | `agent_sdk` |
| Claude Managed Agents | Anthropic 서버 세션 | `managed` |

## 시작

요구: [uv](https://docs.astral.sh/uv/) (Python 은 uv 가 설치), 웹 앱용 Node ≥22 + pnpm 11.

```bash
uv sync
uv run poe web:install
cp apps/api/.env.example apps/api/.env.local     # ANTHROPIC_API_KEY 채우기
uv run poe dev                                   # API :3000 + Web :5173
```

| 주소 | 내용 |
| --- | --- |
| http://localhost:5173 | 웹 화면 (`apps/web`) |
| http://localhost:3000/v1 | API — `agents` · `sessions` · `audit` · `health` |
| http://localhost:3000/api · `/docs` | Swagger · ReDoc (basic auth `DOCS_USER` / `DOCS_PASSWORD`) |

```bash
curl -N http://localhost:3000/v1/agents/assistant/runs \
  -H 'content-type: application/json' \
  -d '{"input": "안녕", "backend": "messages"}'
# SSE: run.started / turn.started / text.delta … / run.completed
# 응답 헤더 x-session-id 를 다음 요청의 session_id 로 → 대화 이어짐
```

`/v1/audit` 의 도구 호출 기록은 세션을 지워도 남는다. 보존 기간과 접근 권한은 배포하는 쪽이 정한다.

## 구조

```
apps/api/                FastAPI 앱 (modules/{agents,health} · migrations · tests)
apps/web/                웹 UI (Vite + React + TS)
packages/agent-core/     이벤트 계약 · Runner · 도구 · 관측 · backends/{messages,agent_sdk,managed}
packages/fastapi-common/ settings · 로그 · 에러 envelope · DB · 문서
docker/                  api · web Dockerfile, compose.yml
```

## 명령 (`uv run poe <task>`)

| 명령 | 역할 |
| --- | --- |
| `dev` · `dev:api` · `dev:web` · `start:api` | 전체 실행 · API · Web · API production |
| `check-types` · `lint` · `test` · `test:e2e` | Python 검사 (CI 와 같음) |
| `check-types:web` · `lint:web` · `test:web` | Web 검사 (CI 와 같음) |
| `lint:fix` · `format` | Python 자동 수정 |
| `db:upgrade` · `db:revision "<msg>"` | 마이그레이션 적용 · 새 리비전 |
| `build:web` · `docker:build` · `docker:build:web` | 웹 번들 · 로컬 이미지 |

## 에이전트 만들기

에이전트는 [registry.py](apps/api/src/api/modules/agents/registry.py)의 `AgentSpec` 이다. 템플릿에는 도구가 없다.

```python
@tool(risk=Risk.READ)                 # 부작용 선언 — 없으면 승인 없이는 돌지 않는다
async def lookup_order(args: LookupInput) -> str:
    """Look up an order's status."""
    return await orders.status(args.order_id)

support = AgentSpec(
    name="support",
    description="Answers order questions.",
    model=settings.AGENT_MODEL,
    instructions=(ROLE,),
    tools=(lookup_order,),
)
```

승인이 필요한 호출이 나오면 run 이 `stop_reason: "approval_required"` 로 멈춘다. 답은 같은 엔드포인트로 보낸다: `{"session_id": "...", "approvals": {"<call_id>": "approve"}}`. 규칙은 [.claude/rules/agent.md](.claude/rules/agent.md).

## 환경 변수

[`apps/api/.env.example`](apps/api/.env.example) 참고. production 은 `ALLOWED_ORIGINS` 를 명시하고(`*` 불가), 배포 환경은 `DOCS_PASSWORD` 기본값을 바꿔야 한다 — 아니면 부팅이 실패한다.

## 작업 방식

[pstack](.claude/rules/pstack.md) · 커밋은 Conventional Commits ([commit-pr](.claude/rules/commit-pr.md)). 릴리스 · Docker 배포 → [docs/ci-cd.md](docs/ci-cd.md).
