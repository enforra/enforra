from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .policy import Decision
from .redaction import REDACTED_VALUE, redact_error_message, redact_payload

__all__ = ["REDACTED_VALUE", "AuditEvent", "LocalAuditLogger", "build_audit_event", "redact_payload"]


@dataclass(frozen=True)
class AuditEvent:
    timestamp: str
    agent: str
    tool_name: str
    decision: Decision
    status: str
    reason: str
    args_redacted: Any
    context_redacted: Any = None
    matched_policy_id: str | None = None
    error: str | None = None
    duration_ms: int | None = None
    enforcement_mode: str | None = None
    observed_decision: Decision | None = None
    effective_decision: Decision | None = None
    shadow: bool | None = None
    observe_mode: bool | None = None


class LocalAuditLogger:
    def __init__(self, path: str | Path = ".enforra/audit.jsonl") -> None:
        # Once, and not for every event. An agent can change the folder of the program, and the log must not go with it.
        self.path = Path(path).absolute()

    def append(self, event: AuditEvent) -> AuditEvent:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(asdict(event), separators=(",", ":")) + "\n")
        return event


def build_audit_event(
    *,
    timestamp: str,
    agent: str,
    tool_name: str,
    decision: Decision,
    status: str,
    reason: str,
    args: dict[str, Any],
    context: dict[str, Any] | None,
    matched_policy_id: str | None,
    duration_ms: int | None,
    error: str | None,
    enforcement_mode: str | None,
    observed_decision: Decision | None,
    effective_decision: Decision | None,
) -> AuditEvent:
    observe_mode = enforcement_mode == "observe"
    return AuditEvent(
        timestamp=timestamp,
        agent=agent,
        tool_name=tool_name,
        decision=decision,
        status=status,
        reason=reason,
        args_redacted=redact_payload(args),
        context_redacted=redact_payload(context) if context is not None else None,
        matched_policy_id=matched_policy_id,
        error=redact_error_message(error) if error is not None else None,
        duration_ms=duration_ms,
        enforcement_mode=enforcement_mode,
        observed_decision=observed_decision,
        effective_decision=effective_decision,
        shadow=True if observe_mode else None,
        observe_mode=True if observe_mode else None,
    )
