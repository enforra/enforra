from __future__ import annotations

import inspect
import warnings
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from typing import Any, Callable, Generic, Literal, TypeVar

from .audit import LocalAuditLogger, build_audit_event
from .policy import Decision, PolicyEvaluationResult, evaluate_policy, load_policy, load_policy_file

T = TypeVar("T")


@dataclass
class ToolExecutionResult(Generic[T]):
    ok: bool
    decision: Decision
    status: Literal["executed", "logged", "blocked", "pending_approval", "failed"]
    reason: str
    tool_name: str
    agent: str
    executed: bool
    result: T | None = None
    error: str | None = None
    observed_decision: Decision | None = None
    effective_decision: Decision | None = None
    enforcement_mode: Literal["enforce", "observe"] = "enforce"
    observe_mode: bool = False
    shadow: bool = False
    matched_policy_id: str | None = None
    # The event could not be written. With `executed`, the tool has run all the same: do not simply run it again.
    audit_failed: bool = False


class EnforraClient:
    def __init__(
        self,
        *,
        policy_path: str | Path | None = None,
        policy: dict[str, Any] | str | None = None,
        audit_path: str | Path = ".enforra/audit.jsonl",
        agent: str | None = None,
    ) -> None:
        if policy_path is not None and policy is not None:
            raise ValueError("give the client policy_path or policy, not both")
        if policy_path is not None:
            self.policy_file = load_policy_file(policy_path)
        elif policy is not None:
            self.policy_file = load_policy(policy)
        else:
            raise ValueError("the client needs policy_path, for a file, or policy, for the rules themselves")
        self.policy_path = None if policy_path is None else str(policy_path)
        self.audit_logger = LocalAuditLogger(audit_path)
        self.agent = agent

    def run_tool(
        self,
        *,
        tool_name: str,
        args: dict[str, Any],
        handler: Callable[[], T],
        context: dict[str, Any] | None = None,
        agent: str | None = None,
    ) -> ToolExecutionResult[T]:
        resolved_agent = agent or self.agent
        if not resolved_agent:
            raise ValueError("agent must be provided on the client or per run_tool call")

        started_at = perf_counter()
        evaluation = evaluate_policy(
            self.policy_file,
            agent=resolved_agent,
            tool_name=tool_name,
            args=args,
            context=context,
        )

        def record(status: str, timestamp: str, error: str | None = None) -> Exception | None:
            """Comes back with the problem when the event could not be written."""
            try:
                self._append_audit_event(
                    timestamp=timestamp,
                    tool_name=tool_name,
                    agent=resolved_agent,
                    args=args,
                    context=context,
                    evaluation=evaluation,
                    status=status,
                    reason=evaluation.reason,
                    duration_ms=_duration_ms(started_at),
                    error=error,
                )
            except Exception as problem:
                return problem
            return None

        def finish(
            status: Literal["executed", "logged", "blocked", "pending_approval", "failed"],
            audit_problem: Exception | None,
            *,
            executed: bool,
            value: T | None = None,
            error: str | None = None,
            reason: str | None = None,
        ) -> ToolExecutionResult[T]:
            if error is None and audit_problem is not None:
                error = _message_of(audit_problem)
            return ToolExecutionResult(
                ok=executed and error is None,
                decision=evaluation.decision,
                status=status,
                reason=evaluation.reason if reason is None else reason,
                tool_name=tool_name,
                agent=resolved_agent,
                executed=executed,
                result=value,
                error=error,
                observed_decision=evaluation.observed_decision,
                effective_decision=evaluation.decision,
                enforcement_mode=evaluation.enforcement_mode,
                observe_mode=evaluation.enforcement_mode == "observe",
                shadow=evaluation.enforcement_mode == "observe",
                matched_policy_id=evaluation.matched_policy_id,
                audit_failed=audit_problem is not None,
            )

        if evaluation.decision in ("block", "require_approval"):
            stopped = "blocked" if evaluation.decision == "block" else "pending_approval"
            return finish(stopped, record(stopped, evaluation.evaluated_at), executed=False)

        # Without this event, nobody could see later that the tool was allowed. So then it does not run.
        if problem := record("decision_logged", evaluation.evaluated_at):
            # The error itself stays in `error`: its message can name a folder of the server.
            return finish(
                "failed",
                problem,
                executed=False,
                reason=(
                    f"{evaluation.reason}, but the tool did not run, "
                    "because the audit log could not be written"
                ),
            )

        try:
            value = handler()
        except BaseException as error:
            message = _message_of(error)
            problem = record("failed", _utc_timestamp(), message)
            if not isinstance(error, Exception):  # somebody ends the program, such as with Ctrl+C
                raise
            return finish("failed", problem, executed=True, error=message)

        if inspect.isawaitable(value):
            warnings.warn(
                f"run_tool does not wait for async functions. {tool_name} only runs when you await the result, "
                "and the audit log cannot say how it ended.",
                RuntimeWarning,
                stacklevel=2,
            )
        done = "logged" if evaluation.decision == "log_only" else "executed"
        return finish(done, record(done, _utc_timestamp()), executed=True, value=value)

    def _append_audit_event(
        self,
        *,
        timestamp: str,
        tool_name: str,
        agent: str,
        args: dict[str, Any],
        context: dict[str, Any] | None,
        evaluation: PolicyEvaluationResult,
        status: str,
        reason: str,
        duration_ms: int,
        error: str | None = None,
    ) -> None:
        event = build_audit_event(
            timestamp=timestamp,
            tool_name=tool_name,
            agent=agent,
            decision=evaluation.decision,
            status=status,
            reason=reason,
            args=args,
            context=context,
            matched_policy_id=evaluation.matched_policy_id,
            duration_ms=duration_ms,
            error=error,
            enforcement_mode=evaluation.enforcement_mode,
            observed_decision=evaluation.observed_decision,
            effective_decision=evaluation.decision,
        )
        self.audit_logger.append(event)


def _message_of(error: BaseException) -> str:
    return str(error) or type(error).__name__


def _duration_ms(started_at: float) -> int:
    return round((perf_counter() - started_at) * 1000)


def _utc_timestamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
