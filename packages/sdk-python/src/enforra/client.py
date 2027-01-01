from __future__ import annotations

import inspect
import warnings
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from typing import Any, Awaitable, Callable, Generic, Literal, TypeVar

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
        call = self._start_call(tool_name=tool_name, args=args, context=context, agent=agent, method="run_tool")
        if stopped := call.stop_or_allow():
            return stopped

        try:
            value = handler()
        except BaseException as error:
            return call.failed(error)

        if inspect.isawaitable(value):
            warnings.warn(
                f"run_tool does not wait for async functions. {tool_name} only runs when you await the result, "
                "and the audit log cannot say how it ended. Use arun_tool, which waits.",
                RuntimeWarning,
                stacklevel=2,
            )
        return call.done(value)

    async def arun_tool(
        self,
        *,
        tool_name: str,
        args: dict[str, Any],
        handler: Callable[[], Awaitable[T]],
        context: dict[str, Any] | None = None,
        agent: str | None = None,
    ) -> ToolExecutionResult[T]:
        """Like `run_tool`, for a tool that is an `async` function: waits until it is done."""
        if inspect.isawaitable(handler):
            if inspect.iscoroutine(handler):
                handler.close()  # otherwise Python also warns that nobody waited for it
            raise TypeError(
                "handler must be a function, and not the coroutine that it returns. "
                "Write handler=lambda: my_tool(...) instead of handler=my_tool(...)"
            )
        call = self._start_call(tool_name=tool_name, args=args, context=context, agent=agent, method="arun_tool")
        if stopped := call.stop_or_allow():
            return stopped

        try:
            value: Any = handler()
            # A tool that is no `async` function has run already. Calling that a failure would invite a second run.
            if inspect.isawaitable(value):
                value = await value
        except BaseException as error:
            return call.failed(error)
        return call.done(value)

    def _start_call(
        self,
        *,
        tool_name: str,
        args: dict[str, Any],
        context: dict[str, Any] | None,
        agent: str | None,
        method: str,
    ) -> _Call:
        resolved_agent = agent or self.agent
        if not resolved_agent:
            raise ValueError(f"agent must be provided on the client or per {method} call")

        started_at = perf_counter()
        evaluation = evaluate_policy(
            self.policy_file,
            agent=resolved_agent,
            tool_name=tool_name,
            args=args,
            context=context,
        )
        return _Call(self, tool_name, resolved_agent, args, context, evaluation, started_at)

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


@dataclass
class _Call:
    """What `run_tool` and `arun_tool` do before and after the tool. Only the call in between differs."""

    client: EnforraClient
    tool_name: str
    agent: str
    args: dict[str, Any]
    context: dict[str, Any] | None
    evaluation: PolicyEvaluationResult
    started_at: float

    def stop_or_allow(self) -> ToolExecutionResult[Any] | None:
        """Writes the decision down. Comes back with a result when the tool must not run."""
        evaluation = self.evaluation
        if evaluation.decision in ("block", "require_approval"):
            stopped: Literal["blocked", "pending_approval"] = (
                "blocked" if evaluation.decision == "block" else "pending_approval"
            )
            return self._finish(stopped, self._record(stopped, evaluation.evaluated_at), executed=False)

        # Without this event, nobody could see later that the tool was allowed. So then it does not run.
        if problem := self._record("decision_logged", evaluation.evaluated_at):
            # The error itself stays in `error`: its message can name a folder of the server.
            return self._finish(
                "failed",
                problem,
                executed=False,
                reason=(
                    f"{evaluation.reason}, but the tool did not run, "
                    "because the audit log could not be written"
                ),
            )
        return None

    def failed(self, error: BaseException) -> ToolExecutionResult[Any]:
        """Raises the error again when somebody ends the program or the task, such as with Ctrl+C or a timeout."""
        message = _message_of(error)
        problem = self._record("failed", _utc_timestamp(), message)
        if not isinstance(error, Exception):
            raise error
        return self._finish("failed", problem, executed=True, error=message)

    def done(self, value: T) -> ToolExecutionResult[T]:
        status: Literal["logged", "executed"] = "logged" if self.evaluation.decision == "log_only" else "executed"
        return self._finish(status, self._record(status, _utc_timestamp()), executed=True, value=value)

    def _record(self, status: str, timestamp: str, error: str | None = None) -> Exception | None:
        """Comes back with the problem when the event could not be written."""
        try:
            self.client._append_audit_event(
                timestamp=timestamp,
                tool_name=self.tool_name,
                agent=self.agent,
                args=self.args,
                context=self.context,
                evaluation=self.evaluation,
                status=status,
                reason=self.evaluation.reason,
                duration_ms=_duration_ms(self.started_at),
                error=error,
            )
        except Exception as problem:
            return problem
        return None

    def _finish(
        self,
        status: Literal["executed", "logged", "blocked", "pending_approval", "failed"],
        audit_problem: Exception | None,
        *,
        executed: bool,
        value: Any = None,
        error: str | None = None,
        reason: str | None = None,
    ) -> ToolExecutionResult[Any]:
        evaluation = self.evaluation
        if error is None and audit_problem is not None:
            error = _message_of(audit_problem)
        return ToolExecutionResult(
            ok=executed and error is None,
            decision=evaluation.decision,
            status=status,
            reason=evaluation.reason if reason is None else reason,
            tool_name=self.tool_name,
            agent=self.agent,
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


def _message_of(error: BaseException) -> str:
    return str(error) or type(error).__name__


def _duration_ms(started_at: float) -> int:
    return round((perf_counter() - started_at) * 1000)


def _utc_timestamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
