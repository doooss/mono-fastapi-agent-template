# mono-fastapi-agent-template

FastAPI 에이전트 백엔드 모노레포 템플릿. uv workspace + Python 3.14 + SQLAlchemy 2 (async, 기본 SQLite) + Alembic + pydantic 2.
에이전트 런타임 하나를 세 백엔드(Messages API · Claude Agent SDK · Claude Managed Agents)로 돌리고, 출력은 같은 이벤트 계약 하나로 낸다.

- `apps/api` — REST + SSE, port 3000, `/v1/*` (Swagger `/api`, ReDoc `/docs`)
- `apps/web` — 독립 웹 UI (Vite + React + TypeScript + Tailwind CSS, port 5173, 개발 시 `/v1` → `:3000` 프록시)
- `packages/agent-core` — 백엔드 무관 에이전트 런타임 (이벤트 · spec · 도구 · 관측 · 백엔드 3종)
- `packages/fastapi-common` — 공유 인프라 (settings · 로그 · request id · 응답 / 에러 envelope · DB · 문서)

**작업 방식 = [pstack](.claude/rules/pstack.md).** 엄밀함이 필요한 작업은 `/pstack:poteto-mode` 로 시작, 머지 전 `/pstack:interrogate` 로 독립 리뷰. 코드 + 테스트가 사양, 변경 이유는 커밋 메시지 · PR. CI 가 커밋마다 형식을 검사한다.

규칙 본문 → [.claude/rules/](.claude/rules/) (Claude Code · Cursor 공용). 트리거에 맞는 파일만 읽는다.

## Rules

| 영역 | 파일 | Trigger |
| --- | --- | --- |
| pstack | [pstack.md](.claude/rules/pstack.md) | 작업 시작 · 리뷰 · 완료 확인 |
| Commit & PR | [commit-pr.md](.claude/rules/commit-pr.md) | 커밋 / PR |
| Code style | [code-style.md](.claude/rules/code-style.md) | 코드 변경 |
| FastAPI | [fastapi.md](.claude/rules/fastapi.md) | `apps/api` 코드 · DB |
| Agent | [agent.md](.claude/rules/agent.md) | `packages/agent-core` · 에이전트 spec · 도구 |
| Monorepo | [monorepo.md](.claude/rules/monorepo.md) | 패키지 간 수정 / 새 앱 · 패키지 / 의존성 |
| Testing | [testing.md](.claude/rules/testing.md) | 테스트 작성 · 수정 |
| Security | [security.md](.claude/rules/security.md) | env / 로그 / 인증 |

## Paths

| 경로 | 역할 |
| --- | --- |
| [.claude/settings.json](.claude/settings.json) | pstack 플러그인 (`pstack@cursor-plugins`) 마켓플레이스 · 활성화 |
| `packages/agent-core/src/agent_core/events.py` | 이벤트 계약 (세 백엔드 출력이 같은 이유) — 백엔드별 번역 = `backends/*` · `tests/test_backends.py` |
| [docs/ci-cd.md](docs/ci-cd.md) | CI(커밋 감사) · 릴리스 · Docker 배포 (opt-in) |

## Commands

```bash
uv sync                                  # 전체 Python 워크스페이스 설치 (Python 3.14, .python-version)
uv run poe web:install                   # apps/web 의존성 설치 (pnpm)
uv run poe dev                           # API(:3000) + Web(:5173) 동시 실행
uv run poe dev:api                       # http://localhost:3000/v1
uv run poe dev:web                       # http://localhost:5173
uv run poe check-types && uv run poe lint && uv run poe test && uv run poe test:e2e
uv run poe check-types:web && uv run poe lint:web && uv run poe test:web && uv run poe build:web
uv run poe db:upgrade                    # 마이그레이션 적용 · db:revision "<msg>" 새 리비전
```

커밋 · 푸시 · PR 은 사용자가 요청할 때만.
