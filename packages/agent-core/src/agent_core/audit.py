"""Audit trail: who ran which tool, with what verdict and outcome — not what it said.

Built from the event stream (like logs and traces), so it is the same on every backend. The
event log keeps full tool input and output to replay a run; an audit row keeps a redacted
summary and outlives the session, so a deleted conversation still answers "what did the agent
do, and who approved it".

What is kept:
- Arguments, with secrets and bodies replaced. A key is checked at any depth: a credential
  nested in `headers` or `auth` is caught. Past `MAX_DEPTH` a value is dropped, not
  stringified, because its keys were never checked.
- A result preview only for JSON output, redacted the same way. Plain text (a page, a file,
  a message, clipped JSON) is content, so only its length is kept.
- Strings are also scanned for common credential shapes (bearer tokens, `token=` in URLs,
  provider key prefixes). That catches a secret under an innocent key, but it is a
  pattern list, not a guarantee: a tool that takes secrets should take them under a
  secret-looking key, or not from the model at all.
"""

import json
import math
import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, Literal

from agent_core.events import (
    AgentEvent,
    ApprovalRequested,
    SubagentCompleted,
    SubagentStarted,
    ToolCall,
    ToolResult,
)
from agent_core.tools import delegate_tool_name

# Key fragments whose value is never stored. Single words match a whole word of the key
# (`token` hides `auth_token`, not `max_tokens`); joined forms catch `privatekey`, `APIKey`.
SECRET_WORDS = frozenset(
    {
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "auth",
        "authorization",
        "bearer",
        "cookie",
        "credential",
        "credentials",
        "signature",
    }
)
SECRET_JOINED = (
    "apikey",
    "privatekey",
    "secretkey",
    "accesskey",
    "sessionkey",
    "clientsecret",
    "authorization",
    "password",
    "passwd",
)
# Content, not a description of the action: matched as the key's last word (`email_body`).
ARG_BODY_WORDS = frozenset(
    {"body", "content", "html", "text", "message", "messages", "prompt", "task"}
)
RESULT_BODY_WORDS = ARG_BODY_WORDS | {"output", "stdout", "stderr", "snippet"}
# Every quantifier is bounded and the scan sees at most `_SCAN` characters: model-written input
# must not be able to make redaction slow.
# The same words as `SECRET_WORDS` / `SECRET_JOINED`, as they appear inside text.
_KEY = (
    r"(?:token|secret|passw(?:or)?d|pwd|passphrase|auth|authorization|bearer|cookie"
    r"|credentials?|signature|api[_-]?key|access[_-]?key|private[_-]?key|session[_-]?key"
    r"|secret[_-]?key)"
)
# After the secret word: a known trailing word, even run together (`secretKey`, `tokenId`,
# `password1`), or whole words (`secret_access_key`) — but not `tokens` or `secretary`.
_KEY_TAIL = r"(?:[_-]?(?:key|id|value|hash|str|string|hex|b64|\d{1,3})|[_-][a-z0-9_-]{0,40})?"
SECRET_VALUES = re.compile(
    r"(?i)"
    # `-----BEGIN … PRIVATE KEY-----` up to its end, or to the end of what is kept.
    r"-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----(?:.|\n){0,4096}?"
    r"(?:-----END [A-Z ]{0,20}PRIVATE KEY-----|\Z)"
    # `https://user:secret@host`, up to the last `@` of the authority.
    r"|(://[^/\s:@]{1,64}:)[^\s/]{1,256}(?=@)"
    # `Cookie: a=1; sid=…`: every cookie, to the end of the line.
    r"|((?<![a-z0-9_-])(?:set-)?cookie(?:\\?[\"'])?\s{0,16}[:=]\s{0,16})[^\r\n\"]{1,1024}"
    # A secret-looking key and its value: `"api_key": "…"`, `password=…`, `X-Amz-Signature=…`,
    # `Authorization: Bot …`, `{\"password\": \"…\"}`.
    r"|((?<![a-z0-9_-])[a-z0-9_-]{0,64}" + _KEY + _KEY_TAIL + r"(?:\\?[\"'])?\s{0,16}[:=]\s{0,16})"
    r"(?:\\?\"(?:[^\"\\]|\\.){0,512}(?:\\?\")?|'(?:[^'\\]|\\.){0,512}'?"
    # An auth scheme (`Bot`, `SSWS`) only when a credential-like token follows, not a next key.
    r"|(?:[a-z][a-z0-9-]{0,20}\s{1,3}(?=[^\s\"':=,;&}]{8,512}(?:[\s\"',;&}]|$)))?"
    r"[^\"'\s,;&}]{1,512})"
    r"|\bbearer\s{1,3}[a-z0-9._~+/=-]{8,512}"
    r"|(?-i:\b(?:sk|rk)[-_][A-Za-z0-9_-]{8,256})"
    r"|\bAKIA[0-9A-Z]{16}\b"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,256}"
    r"|\bxox[abprs]-[A-Za-z0-9-]{8,256}"
    r"|\beyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{0,2048}"
)
PREVIEW_LIMIT = 300
_SCAN = PREVIEW_LIMIT + 200
MAX_DEPTH = 6
MAX_KEYS = 20
MAX_ITEMS = 10

AuditStatus = Literal["ok", "error", "refused", "waiting", "interrupted"]


def _words(key: str) -> list[str]:
    # `HTTPAuthorization` → http_authorization, `apiKey` → api_key.
    snake = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", key[:_SCAN])
    return [w for w in re.split(r"[^a-z0-9]+", snake.lower()) if w]


def _is_secret_key(key: str) -> bool:
    words = _words(key)
    joined = "".join(words)
    return any(w in SECRET_WORDS for w in words) or any(j in joined for j in SECRET_JOINED)


def _marker(key: str, body_words: frozenset[str]) -> str | None:
    if _is_secret_key(key):
        return "[redacted]"
    words = _words(key)
    if words and words[-1] in body_words:
        return "[redacted body]"
    return None


def _cut(text: str) -> str:
    return text if len(text) <= PREVIEW_LIMIT else f"{text[: PREVIEW_LIMIT - 1]}…"


def _clean(text: str) -> str:
    """Scrubbed and cut. Only the start is scanned: a secret past the cut is not kept anyway."""
    # Postgres text rejects NUL; UTF-8 rejects lone surrogates (an emoji cut in half).
    text = text[:_SCAN].replace("\x00", "").encode("utf-8", "replace").decode("utf-8")
    text = SECRET_VALUES.sub(lambda m: f"{''.join(g for g in m.groups() if g)}[redacted]", text)
    return _cut(text)


def _secret_pair(value: Any) -> bool:
    """`["X-Api-Key", "…"]` or `{"name": "X-Api-Key", "value": "…"}`: a header given as data.
    Any two-item list led by a secret-looking word counts: that hides data, never leaks it."""
    if isinstance(value, list | tuple):
        return len(value) == 2 and isinstance(value[0], str) and _is_secret_key(value[0])
    # `{"Name": "/prod/db/password", "Value": …}` (AWS) as well as `{"name": …, "value": …}`.
    fields = {str(k).lower(): v for k, v in value.items()}
    return "value" in fields and any(
        isinstance(fields.get(k), str) and _is_secret_key(fields[k]) for k in ("name", "key")
    )


def text_field(value: str, limit: int) -> str:
    """A name or id the model chose, safe for a text column: no NUL, no lone surrogate."""
    return value[:limit].replace("\x00", "").encode("utf-8", "replace").decode("utf-8")


def redact(value: Any, body_words: frozenset[str] = ARG_BODY_WORDS, depth: int = 0) -> Any:
    """A copy safe to keep: secrets and bodies replaced, strings cut, size and depth capped."""
    if isinstance(value, str):
        return _clean(value)
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)  # NaN is not JSON; Postgres json rejects it.
    if isinstance(value, bool | int | float) or value is None:
        return value
    if depth >= MAX_DEPTH:
        return "[nested]"
    if isinstance(value, list | tuple):
        if _secret_pair(value):
            return [_clean(value[0]), "[redacted]"]
        return [redact(item, body_words, depth + 1) for item in list(value)[:MAX_ITEMS]]
    if isinstance(value, dict):
        pair = _secret_pair(value)
        out: dict[str, Any] = {}
        for key, item in list(value.items())[:MAX_KEYS]:
            name = _clean(str(key))
            marker = (
                "[redacted]"
                if pair and str(key).lower() == "value"
                else _marker(str(key), body_words)
            )
            if marker == "[redacted]" and (isinstance(item, bool) or item is None):
                marker = None  # `signature_required: true` says nothing secret
            out[name] = marker if marker is not None else redact(item, body_words, depth + 1)
        return out
    return f"[{type(value).__name__}]"


def preview(output: str) -> str:
    """A tool result's preview: redacted JSON, or only the size of anything else."""
    try:
        parsed = json.loads(output)
    except ValueError, RecursionError:
        parsed = None
    if isinstance(parsed, dict | list):
        return _cut(json.dumps(redact(parsed, RESULT_BODY_WORDS), ensure_ascii=False))
    return f"[{len(output)} chars]" if output else ""


@dataclass(kw_only=True)
class AuditRecord:
    agent: str
    call_id: str
    tool: str
    permission: str
    """The gate's verdict (allow, approved, ask, human_only, deny), or "unknown"."""
    status: AuditStatus
    """`interrupted`: it ran (or was let through) but no result was recorded. A `waiting` row
    stays as it is: the answer is a new row with the same call_id in the run that resumed it."""
    args: dict[str, Any]
    result_preview: str = ""
    duration_ms: int | None = None
    ts: float = 0.0


def audit_records(events: Iterable[AgentEvent]) -> list[AuditRecord]:
    """One record per tool call or delegation in the run, in call order."""
    records: list[AuditRecord] = []
    open_calls: dict[tuple[str, str], AuditRecord] = {}

    def start(record: AuditRecord) -> None:
        records.append(record)
        open_calls[(record.agent, record.call_id)] = record

    for event in events:
        match event:
            case ToolCall():
                ran = event.permission in ("allow", "approved")
                start(
                    AuditRecord(
                        agent=event.agent,
                        call_id=event.call_id,
                        tool=event.name,
                        permission=event.permission,
                        status="interrupted" if ran else "refused",
                        args=redact(event.input),
                        ts=event.ts,
                    )
                )
            case SubagentStarted():
                start(
                    AuditRecord(
                        agent=event.agent,
                        call_id=event.call_id,
                        tool=delegate_tool_name(event.name),
                        permission=event.permission,
                        status="interrupted",
                        args={"task": "[redacted body]"},
                        ts=event.ts,
                    )
                )
            case ApprovalRequested():
                record = open_calls.pop((event.agent, event.call_id), None)
                if record is not None:
                    record.status = "waiting"
            case ToolResult() | SubagentCompleted():
                record = open_calls.pop((event.agent, event.call_id), None)
                if record is None:
                    # Answered without a call in this run: a resume that died took it before.
                    record = AuditRecord(
                        agent=event.agent,
                        call_id=event.call_id,
                        tool=delegate_tool_name(event.name)
                        if isinstance(event, SubagentCompleted)
                        else event.name,
                        permission="unknown",
                        status="interrupted",
                        args={},
                        ts=event.ts,
                    )
                    records.append(record)
                elif record.status == "interrupted":
                    record.status = "error" if event.is_error else "ok"
                record.result_preview = preview(event.output)
                record.duration_ms = event.duration_ms
            case _:
                pass
    return records
