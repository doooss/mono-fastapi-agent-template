# pstack

작업 방식은 [pstack](https://github.com/cursor/plugins/tree/main/pstack)을 따른다. 작업 추적 파일, 현재 사양 문서, ADR을 따로 두지 않는다. 코드와 테스트가 사양이고, 변경 이유는 커밋 메시지와 PR에 남긴다.

## 설치

- Claude Code: 저장소를 열면 [`.claude/settings.json`](../settings.json)이 `pstack@cursor-plugins` 설치를 제안한다. 수동 설치는 `/plugin marketplace add cursor/plugins` 후 `/plugin install pstack@cursor-plugins`.
- Cursor: `/add-plugin pstack`.
- 처음 한 번 모델을 고른다. Claude Code `/pstack:setup-pstack`, Cursor `/setup-pstack`. 설정은 개인 파일(`~/.claude/rules/pstack-models.md`)에 저장되며 저장소에 넣지 않는다.

## 작업

1. 엄밀함이 필요한 작업은 `/pstack:poteto-mode`(Cursor `/poteto-mode`)로 시작한다. 요청에 맞는 playbook(Bug fix, Feature, Refactoring, Investigation 등)의 단계를 그대로 따른다.
2. 머지 전 독립 컨텍스트 리뷰를 받는다(`/pstack:interrogate`). 막는 결함을 고치고 다시 확인한다.
3. 완료는 실제 산출물로 확인한다. 검사는 CI와 같은 `uv run poe check-types` · `uv run poe lint` · `uv run poe test` · `uv run poe test:e2e` · `check-types:web` · `lint:web` · `test:web` · `build:web`, 동작은 `uv run poe dev` 로 띄워 실제 요청으로 본다. 실행한 명령과 결과를 PR `Ship gate`에 남긴다.
4. 긴 작업을 멈추거나 이어받을 때는 Pause safely, Session pickup playbook을 쓴다. 진행 상태는 브랜치, 커밋, PR에 남긴다.

## 사람이 필요한 지점

- 되돌릴 수 없는 작업(공유 브랜치 force push, 배포, 데이터 삭제, 고객에게 가는 메시지)은 멈추고 확인을 받는다.
- 계정, 권한, 결제, 시크릿 발급처럼 사람만 할 수 있는 일과 에이전트가 직접 관찰할 수 없는 동작 확인(실기기, 외부 콘솔, 수신함)은 PR 본문이나 이슈에 할 일로 남기고, 기다리지 않아도 되는 작업은 계속 진행한다.
