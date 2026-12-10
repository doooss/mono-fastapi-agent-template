# Agent runtime

`packages/agent-core` · 에이전트 spec(`apps/api/src/api/modules/agents/registry.py`) · 도구에 적용.
이벤트 계약 = `agent_core/events.py`, 백엔드별 매핑 = `agent_core/backends/*` · `packages/agent-core/tests/test_backends.py`.

## 불변조건 (세 백엔드 출력이 같은 이유)

1. **이벤트 계약 = `agent_core/events.py` 하나.** 백엔드는 네이티브 스트림을 `ctx.emit(AgentEvent)` 로 번역만 한다. 새 이벤트 타입이 필요하면 계약을 먼저 바꾸고 세 백엔드를 같은 커밋에서 맞춘다.
2. **도구 실행 = `RunContext.execute_tool` 하나.** 권한 판정 · 검증 · timeout · 결과 자르기 · tool.call / tool.result 이벤트가 여기서만 일어난다. 백엔드가 도구 핸들러를 직접 부르지 않는다.
3. **로그 · trace · 감사 기록 · 합계 · 최종 출력 = 이벤트에서만 계산** (`observe.py`, `audit.py`, `Runner`). 감사 기록은 재생용이 아니다 — 인자의 시크릿 키(어느 깊이든)와 본문은 가리고, 결과는 JSON 이면 같은 방식으로 가린 미리보기, 그 밖의 텍스트는 길이만 남긴다. 문자열 값의 자격 증명 모양(bearer, URL `token=`, 키 접두사)도 가리지만 패턴 목록일 뿐 — 시크릿을 받는 도구는 시크릿다운 키로 받거나 모델에게서 받지 않는다. 새 시크릿 키 이름은 `audit.SECRET_WORDS`(키) 와 `_KEY`(문자열 안) 양쪽에, 새 값 모양은 `SECRET_VALUES` 에 더한다. 감사 행 쓰기는 savepoint 안이라 실패해도 run 완료를 막지 않는다. 백엔드가 알려주는 usage 합계 · 비용 · 결과 문자열을 쓰지 않는다. 공급자가 보내지 않은 토큰 수는 0 이 아니라 `None`(모름)이고, 일부 호출만 보고된 합계는 `Usage.partial`(최솟값, 화면에 `≥`)이다 — 모르는 값을 0 으로 더하면 비용이 조용히 줄어든다. 재시도된 모델 요청은 같은 `turn` 번호에 `attempt` 를 올린 `turn.started` 로 알린다 — 소비자는 그 턴에 보여 준 텍스트를 버리고 다시 시작하며(실패한 시도의 텍스트는 최종 출력에 남지 않는다), 버려진 시도의 사용량은 모르므로 합계는 `partial` 이다. Managed 는 실패했거나 끝나지 않은 요청 뒤의 재요청을 이렇게 알린다. Messages 는 응답 도중에 재시도하지 않는다. Agent SDK 는 CLI 가 끊긴 응답을 스스로 닫고(그 표시 `abandoned_blocks` 는 Python SDK 가 버린다) 재요청을 새 턴으로 보내므로 재시도가 한 턴 더로 보인다 — 텍스트는 턴마다 새로 시작해 최종 출력에 섞이지 않는다. 끊긴 응답은 `message_delta` 없이 닫히므로 그 턴의 output 수는 `None` 이다.
4. **모델이 보는 것 = 같은 문자열.** system prompt = `context.system_prompt(spec)`, 도구 설명 = `ToolSpec.description`, 서브에이전트 = `delegate_to_<name>` 도구. 백엔드별 기본 prompt · 내장 도구 · 설정 파일은 끈다 (Agent SDK `tools=[]` · `setting_sources=[]` · 문자열 system prompt, Managed 는 `agent_toolset` 없음).

## 도구 추가

```python
class SearchInput(ToolInput):
    query: str = Field(description="...")


@tool(risk=Risk.READ)
async def search(args: SearchInput) -> str:
    """Search ... (설명 = 모델이 읽는 문서)."""
```

→ `AgentSpec(tools=(search,))`.

**`risk` 는 도구가 낼 수 있는 부작용이다** (`agent_core/permissions.py`). 선언하지 않으면 `EXTERNAL` 로 보고 승인 없이는 돌지 않는다. 세션이 끝나도 남는 권한을 만드는 도구(공유 링크 · API 키 · 예약 작업)는 `persistent=True` — 사람만 승인할 수 있다. `AgentSpec(permissions=PermissionPolicy(...))` 로 자동 허용 위험(기본: read 만) · 항상 묻거나 막을 도구를 정한다. 사용자 · 배포 설정(`Runner.stream(permissions=...)`)은 이를 더 엄격하게만 바꾸고, 정하지 않은 항목은 그대로 둔다. 서브에이전트는 설정과 부모의 ask / deny 를 따르되 자동 허용 위험은 자기 것을 쓴다. 막은 도구는 모델에 보이지 않는다. 판정 규칙을 바꾸면 `packages/agent-core/tests/corpora/permission_gate.jsonl` 에 사례를 더한다 — 사례마다 실제 Runner 로 판정한다. 지금 판정(`expected_current`)보다 더 엄격해야 할 사례는 `expected_secure` 를 다르게 두고 `known_gap` 으로 표시해 알려진 빈틈을 추적한다(빈틈을 고치면 `expected_current` 가 실패하니 갱신한다). 멈출 수 없어 거부하는 `refused_*` 는 빈틈이 아니라 의도한 fail-closed 다.

**승인은 콜백이 아니라 실행 중단 · 재개다.** 승인이 필요한 호출이 나오면 그 턴의 나머지 호출을 마치고 run 이 `approval_required` 로 끝난다(`approval.requested` 이벤트, 대기 호출은 세션 상태에 저장). 다음 요청의 `approvals: {call_id: "approve" | "deny"}` 가 같은 call_id 에만 답하고 새 메시지 없이 이어 간다 — 답하지 않은 호출 · 새 메시지와 함께 남은 호출은 거부다. 관찰자(SSE)가 끊겨도 대기 중인 호출은 자동 승인되거나 실행되지 않는다. deny 규칙은 승인보다 먼저이고, 거부한 호출은 정책이 바뀌어도 돌지 않는다. 승인된 호출은 많아야 한 번 실행된다 — 재개가 시작될 때 대기 호출을 "처리 중"으로 저장하고, 백엔드가 결과를 넣은 직후 `ctx.checkpoint` 로 상태를 저장한다. 그 사이에 run 이 죽은 호출은 다시 실행하지 않고 "중단됨(결과 불명)" 결과로 모델에 알린다. 멈췄다 이어 갈 수 없는 경우(Agent SDK 백엔드 — CLI 가 호출을 run 사이에 들고 있을 수 없다, 서브에이전트 안의 호출)는 실행하지 않고 모델에 오류 결과로 알린다. 새 백엔드는 `supports_approval` · `ToolOutcome.pending` · `RunContext.resume_pending` + `checkpoint` 로 맞춘다(checkpoint 없이 재개하면 run 이 실패한다). Managed 는 호출을 기다리는 세션에 결과와 새 메시지를 한 요청으로 보내고, 거절되면(대기 중인 세션은 호출을 정리하는 이벤트만 받는다) 결과만 보내고, 세션이 그 결과에 답해 `end_turn` 으로 쉴 때 메시지를 보낸다 — 실행 중에 보내면 앞 턴 뒤에 쌓여 run 이 그 답을 기다리지 않고 끝날 수 있다. 그 결과에만 답한 턴은 메시지의 `max_turns` 에 세지 않는다. 그 전에 run 이 멈추면(승인 · 거절) 못 보낸 메시지는 세션 상태에 남아 다음 run 의 메시지 앞에 간다. 남은 메시지는 보냈거나 그 메시지 탓에 거절되면(400) 상태에서 지운다(checkpoint) — 한 번만 간다. 다른 이유(연결 · 5xx · 취소)로 못 보내면 앞 run 의 메시지는 남고 이 run 의 메시지는 run 실패와 함께 사용자에게 보인다. 결과를 보낸 뒤 세션이 실행 중이 아니면(앞서 실패한 재개가 이미 보낸 결과라 무시됨) 기다릴 idle 이 없으므로 메시지를 바로 보낸다 — 판단은 `answering` 표시가 아니라 `sessions.retrieve` 의 상태로 한다. run 의 `output` 은 마지막 턴의 글이라 결과에 답한 글은 스트림에만 보인다. 이미 답한 호출에 결과를 다시 보내도 무시될 뿐이다.

실패는 예외로 던지면 된다 — 모델에는 오류 결과로 간다. 결과는 문자열, 크기는 `ContextPolicy.tool_result_max_chars` 로 잘린다.

## 백엔드 추가

`Backend` 프로토콜(`name`, `run(ctx, prompt, state) -> BackendResult`) 구현 → `api/main.py` `build_backends`. 네이티브 이벤트 → `TurnStarted` · `TextDelta` · `TurnCompleted`(usage) · `Context*` 번역은 순수 함수 / 클래스로 떼어 `tests/test_backends.py` 에 실제 SDK 타입으로 테스트한다.

## Prompt

prompt · 도구 설명은 영어, 사용자 응답 언어는 prompt 로 지정한다. 테스트에서 prompt 문구 자체를 단언하지 않는다.
