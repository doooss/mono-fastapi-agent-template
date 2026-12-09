# Commit & PR

커밋과 PR 에 변경 목적과 검증 근거가 보여야 한다. CI 가 커밋마다 형식을 감사한다 ([ci-cd](../../docs/ci-cd.md)).

## 메시지 — Conventional Commits

```
<type>(<scope>): <subject>

<본문 — 왜 바꿨나. 코드만 봐서는 알 수 없는 이유와 제약>
```

- `type`: `feat` `fix` `perf` `refactor` `revert` `docs` `test` `build` `ci` `style` `chore`. `subject` = 영문 imperative, lowercase, ≤72자 (넘으면 CI warning).
- 본문 = 무엇이 아니라 **왜**. 작업 · 사양 · 결정 문서를 따로 두지 않으므로 커밋 메시지가 변경 이유의 기록이다.
- 배포 산출물(src · Dockerfile · pyproject.toml · uv.lock · migrations · VERSION)을 바꾸는 커밋을 `docs` / `ci` 로 쓰면 CI error — 릴리스는 docs / ci 만 쌓이면 배포를 생략하기 때문.
- 공개 계약이 깨지면 `!` 또는 `BREAKING CHANGE:` → 릴리스 노트 최상단.

## 커밋 단위

- 커밋 전 스테이징된 diff 를 확인한다. PR squash 로 합쳐도 된다 — 본문(이유) 유지.
- CI 감사는 커밋 단위 — 머지 전 자기 feature 브랜치의 error 커밋은 fixup + `--force-with-lease` 로 정리.

## Branch · PR

| 흐름 | 규칙 |
| --- | --- |
| 기본 (trunk) | `main` 직접 또는 짧은 feature 브랜치 → PR (squash) |
| 릴리스 on (`vars.RELEASE_ENABLED`) | `feature/* → develop` (canary) → Production Release (stable) / `main` 직접 PR = hotfix |

본문 = [pull_request_template.md](../../.github/pull_request_template.md). `What is this PR?` = 변경 요약 + 배포 영향 (env · DB 마이그레이션 · Dockerfile). `Links` = 이슈 · 관련 PR 만 (문서 경로 나열 X). `Ship gate` = 실제로 실행한 근거로 체크 ([pstack.md](pstack.md)).
PR 제목 · `Changes` 커밋 목록 · `Why PR?` 체크 · 라벨은 `pr-automation.yml` 이 채운다 — 자동 생성 블록은 직접 고치지 않는다.

## Agent rules

1. 커밋 · 푸시는 사용자가 요청할 때만. 커밋 전 `git config user.email` 이 저장소 소유자 계정인지 확인.
2. 버전(`apps/*/VERSION`, `pyproject.toml` `version`)은 올리지 않는다 — 릴리스 파이프라인이 기록.
3. `--no-verify` · 공유 브랜치 force push 금지. 비밀값을 메시지 / diff 에 넣지 않는다.
