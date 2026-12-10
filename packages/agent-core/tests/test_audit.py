import json
import time

import pytest

from agent_core import (
    AgentEvent,
    ApprovalRequested,
    SubagentCompleted,
    SubagentStarted,
    ToolCall,
    ToolResult,
    audit_records,
)
from agent_core.audit import MAX_DEPTH, PREVIEW_LIMIT, preview, redact
from agent_core.context import clip


def test_secrets_are_redacted_at_any_depth_and_bodies_are_not_kept() -> None:
    args = {
        "url": "https://api.example.test/v1",
        "headers": {"Authorization": "Bearer sk-live", "X-Trace": "t1", "X-API-Key": "k"},
        "config": {"nested": [{"client_secret": "s", "name": "n", "apiKey": "k"}]},
        "emailBody": "dear …",
        "content": "the document",
    }
    assert redact(args) == {
        "url": "https://api.example.test/v1",
        "headers": {"Authorization": "[redacted]", "X-Trace": "t1", "X-API-Key": "[redacted]"},
        "config": {
            "nested": [{"client_secret": "[redacted]", "name": "n", "apiKey": "[redacted]"}]
        },
        "emailBody": "[redacted body]",
        "content": "[redacted body]",
    }


def test_keys_that_only_look_like_secrets_are_kept() -> None:
    kept = {
        "author": "a",
        "max_tokens": 5,
        "oauth_scope": "read",
        "query": "q",
        "signature_required": True,
        "note": "tokens=1000 secretary: Jane PK-12345678",
    }
    assert redact(kept) == kept


@pytest.mark.parametrize(
    "value",
    [
        "https://x.test/cb?code=abc123&token=SECRET123",
        "Authorization: Bearer SECRET123",
        '{"api_key": "SECRET123"}',
        "use sk-ant-SECRET123abc",
        "AKIAABCDEFGHIJKLMNOP",
        "login with password=SECRET123 now",
        "AWS_SECRET_ACCESS_KEY=SECRET123",
        '{"password": "SECRET123 horse battery"}',
        '{\\"password\\": \\"SECRET123\\"}',
        "https://b.s3.test/o?X-Amz-Credential=SECRET123&X-Amz-Signature=SECRET123",
        "postgres://admin:SECRET123@db/app",
        "-----BEGIN RSA PRIVATE KEY-----\nSECRET123\n-----END RSA PRIVATE KEY-----",
        "Cookie: sid=SECRET123",
        '{"password": "SECRET123' + "x" * 600,
        '{"password": "ab\\"SECRET123"}',
        "passphrase=SECRET123",
        "x-auth: SECRET123",
        "const secretKey = 'SECRET123'",
        "tokenId=SECRET123 passwordHash: SECRET123 password1=SECRET123",
        "Cookie: theme=dark; sid=SECRET123",
        "Authorization: Bot SECRET123",
        "https://user:p@SECRET123@host/x",
        "GITHUB_TOKEN_FOR_DEPLOYMENT_PIPELINE=SECRET123",
    ],
)
def test_credential_shapes_are_redacted_under_any_key(value: str) -> None:
    kept = json.dumps(redact({"note_ref": value, "pairs": [["Authorization", value]]}))
    for secret in ("SECRET123", "AKIAABCDEFGHIJKLMNOP", "horse"):
        assert secret not in kept


@pytest.mark.parametrize(
    "headers",
    [
        [["X-Api-Key", "SECRET123"], ["Accept", "json"]],
        [{"name": "X-Api-Key", "value": "SECRET123"}, {"name": "Accept", "value": "json"}],
        [{"name": "display", "key": "auth_token", "value": "SECRET123", "Accept": "json"}],
        [{"Name": "/prod/db/password", "Value": "SECRET123"}],
        # The pair rule hides `value`; the other keys are still checked by name.
        [{"name": "Authorization", "value": "x", "password": "SECRET123", "api_key": "SECRET123"}],
        {"HTTPAuthorization": "SECRET123", "privatekey": "SECRET123", "Accept": "json"},
    ],
)
def test_headers_given_as_data_are_redacted_by_name(headers: object) -> None:
    kept = json.dumps(redact({"headers": headers}))
    assert "SECRET123" not in kept


def test_redaction_time_does_not_grow_with_the_input() -> None:
    # Model-written input: a slow pattern would stall the server while the run finishes.
    started = time.perf_counter()
    redact({"query": "select-" * 20_000, "select-" * 5_000: "x"})
    preview(json.dumps({"sequence": "ACGT" * 5_000}))
    assert time.perf_counter() - started < 0.5


def test_deep_large_or_odd_values_are_cut_not_copied_through() -> None:
    deep: dict[str, object] = {"leak": "x"}
    for _ in range(MAX_DEPTH + 2):
        deep = {"a": deep}
    assert "leak" not in json.dumps(redact(deep))
    assert "[nested]" in json.dumps(redact(deep))
    assert len(redact("x" * 10_000)) == PREVIEW_LIMIT
    assert len(redact(list(range(100)))) == 10
    assert redact({"n": float("nan"), "b": b"raw", "z": "a\x00b", "s": "cut \ud83d"}) == {
        "n": "nan",
        "b": "[bytes]",
        "z": "ab",
        "s": "cut ?",
    }
    # An emoji cut in half by an API must not reach the database as a lone surrogate.
    preview('{"title": "\\ud83d cut"}').encode("utf-8")


def test_result_previews_keep_redacted_json_and_only_the_size_of_text() -> None:
    assert json.loads(preview('{"access_token": "abc", "id": 7, "text": "body"}')) == {
        "access_token": "[redacted]",
        "id": 7,
        "text": "[redacted body]",
    }
    assert preview("the page") == "[8 chars]"
    assert preview("[" * 100_000) == "[100000 chars]"
    # Clipped JSON no longer parses: it must not fall back to raw text.
    big = json.dumps({"access_token": "SECRET123", "rows": ["r" * 50] * 1000})
    assert "SECRET123" not in preview(clip(big, 2000))


def _call(call_id: str, name: str, permission: str = "allow", **input: object) -> ToolCall:
    return ToolCall(call_id=call_id, name=name, input=dict(input), permission=permission)


def _result(call_id: str, name: str, *, is_error: bool = False) -> ToolResult:
    return ToolResult(call_id=call_id, name=name, output="done", is_error=is_error, duration_ms=5)


def test_one_record_per_call_with_its_verdict_and_outcome() -> None:
    events: list[AgentEvent] = [
        _call("1", "lookup", id="A"),
        _result("1", "lookup"),
        _call("2", "send", "approved", api_key="k"),
        _result("2", "send", is_error=True),
        _call("3", "wipe", "deny"),
        _result("3", "wipe", is_error=True),
        _call("4", "share", "human_only"),
        ApprovalRequested(
            call_id="4", name="share", input={}, permission="human_only", reason="lasting"
        ),
        SubagentStarted(call_id="5", name="researcher", task="find x", permission="approved"),
        SubagentCompleted(
            call_id="5", name="researcher", output="found", is_error=False, duration_ms=9
        ),
        # Answered without a call in this run: a resume that died took it earlier.
        _result("6", "send", is_error=True),
        # Let through, but the run ended before a result (closed stream, crash).
        _call("7", "send", "approved"),
        # The same id again in one run is a second call, not an overwrite.
        _call("1", "lookup", id="B"),
        _result("1", "lookup"),
    ]
    records = audit_records(events)
    assert [(r.call_id, r.tool, r.permission, r.status) for r in records] == [
        ("1", "lookup", "allow", "ok"),
        ("2", "send", "approved", "error"),
        ("3", "wipe", "deny", "refused"),
        ("4", "share", "human_only", "waiting"),
        ("5", "delegate_to_researcher", "approved", "ok"),
        ("6", "send", "unknown", "interrupted"),
        ("7", "send", "approved", "interrupted"),
        ("1", "lookup", "allow", "ok"),
    ]
    assert records[1].args == {"api_key": "[redacted]"}
    assert records[4].args == {"task": "[redacted body]"}
    assert (records[0].result_preview, records[0].duration_ms) == ("[4 chars]", 5)
    assert records[7].args == {"id": "B"}


def test_calls_with_the_same_id_in_different_agents_stay_apart() -> None:
    parent = _call("c", "lookup")
    child = _call("c", "lookup")
    child.agent = "main/researcher#x"
    assert len(audit_records([parent, child])) == 2
