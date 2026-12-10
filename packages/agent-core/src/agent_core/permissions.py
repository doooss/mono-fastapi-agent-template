"""Tool permissions: what a tool call may do without a person saying yes.

Every tool declares a `Risk` — the side effect it can have. `decide` turns the tool and the
run's `PermissionPolicy` into one of four verdicts, in `RunContext.execute_tool` and nowhere
else, so the gate is the same on every backend.

- allow      run it.
- ask        needs approval before it runs. An automated reviewer may give it.
- human_only needs a person's approval — the tool grants something that outlives the
             session (a share link, an API key, a scheduled job), so no reviewer may.
- deny       never runs in this run.

Policies only get stricter as they are combined: user settings and parent agents tighten,
they never loosen (`PermissionPolicy.tightened`).
"""

from dataclasses import dataclass
from enum import StrEnum
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from agent_core.tools import ToolSpec


class Risk(StrEnum):
    READ = "read"
    """No side effects: reads data this service already owns."""
    EGRESS = "egress"
    """Reaches another host. The request itself (URL, query) can carry data out."""
    WRITE_LOCAL = "write_local"
    """Changes this service's own data (rows, files) for the current user."""
    EXEC = "exec"
    """Runs code or commands."""
    EXTERNAL = "external"
    """Side effects outside this service: messages, payments, third-party writes."""


class Verdict(StrEnum):
    ALLOW = "allow"
    ASK = "ask"
    HUMAN_ONLY = "human_only"
    DENY = "deny"


@dataclass(frozen=True)
class Decision:
    verdict: Verdict
    reason: str


DEFAULT_AUTO_ALLOW = frozenset({Risk.READ})


@dataclass(frozen=True, kw_only=True)
class PermissionPolicy:
    auto_allow: frozenset[Risk] | None = None
    """Risks that run without approval. None: on an agent, `DEFAULT_AUTO_ALLOW` (reads only);
    in settings passed to `Runner.stream`, "leave the agent's choice alone"."""
    ask: frozenset[str] = frozenset()
    """Tool names that always need approval, whatever their risk."""
    deny: frozenset[str] = frozenset()
    """Tool names that never run, and are not offered to the model."""

    @property
    def allowed(self) -> frozenset[Risk]:
        return DEFAULT_AUTO_ALLOW if self.auto_allow is None else self.auto_allow

    def tightened(self, other: PermissionPolicy | None) -> PermissionPolicy:
        """This policy narrowed by `other` (settings, a parent): fewer auto-allowed risks,
        more asked and denied tools, never looser. `other.auto_allow=None` narrows nothing."""
        if other is None:
            return self
        allowed = self.allowed if other.auto_allow is None else self.allowed & other.auto_allow
        return PermissionPolicy(
            auto_allow=allowed, ask=self.ask | other.ask, deny=self.deny | other.deny
        )


def decide(tool: ToolSpec, policy: PermissionPolicy) -> Decision:
    if tool.name in policy.deny:
        return Decision(Verdict.DENY, "denied by policy")
    # Before auto_allow: a lasting grant reaches a person even when its risk is allowed.
    if tool.persistent:
        return Decision(Verdict.HUMAN_ONLY, "grants access that outlives the session")
    if tool.name in policy.ask:
        return Decision(Verdict.ASK, "approval required by policy")
    if tool.risk in policy.allowed:
        return Decision(Verdict.ALLOW, f"{tool.risk} is allowed")
    return Decision(Verdict.ASK, f"{tool.risk} needs approval")
