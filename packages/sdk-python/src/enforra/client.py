from __future__ import annotations

import functools
import inspect
import warnings
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from typing import Any, Awaitable, Callable, Generic, Literal, ParamSpec, TypeVar

from .audit import LocalAuditLogger, build_audit_event
from .policy import Decision, PolicyEvaluationResult, evaluate_policy, load_policy, load_policy_file

P = ParamSpec("P")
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


class ToolCallStopped(Exception):
    """A function with the decorator `EnforraClient.tool` did not run. `call` says why."""

    def __init__(self, call: ToolExecutionResult[Any]) -> None:
        super().__init__(call)
        self.call = call

    def __str__(self) -> str:
        return f"{self.call.tool_name} did not run: {self.call.decision}, {self.call.reason}"


class EnforraClient:
    def __init__(
        self,
        *,
        policy_path: str | Path | None = None,
        policy: dict[str, Any] | str | None = None,
        audit_path: str | Path = ".enforra/audit.jsonl",
        agent: str | None = None,
        audit_integrity: Literal["none", "hash_chain"] = "none",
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
        self.audit_logger = LocalAuditLogger(audit_path, audit_integrity)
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

    def tool(
        self,
        name: str | None = None,
        *,
        when_stopped: Callable[[ToolExecutionResult[Any]], Any] | None = None,
    ) -> Callable[[Callable[P, T]], Callable[P, T]]:
        """Checks every call of a function, which the rules know by its own name or by `name`.

        The rules see all arguments by their names. A call that is stopped raises `ToolCallStopped`, or comes back with
        what `when_stopped` makes of the result."""
        if name is not None and not isinstance(name, str):
            raise TypeError("write the decorator with brackets: @client.tool()")

        def decorate(function: Callable[P, T]) -> Callable[P, T]:
            tool_name = name or function.__name__
            signature = inspect.signature(function)
            _check_that_rules_can_see(function, tool_name, signature)

            @functools.wraps(function)
            def checked(*args: P.args, **kwargs: P.kwargs) -> T:
                given = signature.bind(*args, **kwargs)
                given.apply_defaults()
                raised: list[Exception] = []

                def handler() -> T:
                    try:
                        return function(*given.args, **given.kwargs)
                    except Exception as error:
                        raised.append(error)
                        raise

                call = self.run_tool(tool_name=tool_name, args=dict(given.arguments), handler=handler)
                if not call.executed:
                    if when_stopped is None:
                        raise ToolCallStopped(call)
                    return when_stopped(call)  # type: ignore[no-any-return]
                if call.audit_failed:
                    warnings.warn(
                        f"{tool_name} has run, but the audit log could not be written, so it has a gap here.",
                        RuntimeWarning,
                        stacklevel=2,
                    )
                if raised:
                    raise raised[0]
                return call.result  # type: ignore[return-value]

            return checked

        return decorate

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


def _check_that_rules_can_see(
    function: Callable[..., Any], tool_name: str, signature: inspect.Signature
) -> None:
    if inspect.iscoroutinefunction(function) or inspect.isasyncgenfunction(function):
        raise TypeError(f"{tool_name} is an async function, and the decorator does not wait for it. Use arun_tool")
    for parameter in signature.parameters.values():
        if parameter.kind in (parameter.VAR_POSITIONAL, parameter.VAR_KEYWORD):
            raise TypeError(
                f"{tool_name} takes any arguments with {parameter}, and no rule can look into these. "
                "Give each argument a name"
            )


def _message_of(error: BaseException) -> str:
    return str(error) or type(error).__name__


def _duration_ms(started_at: float) -> int:
    return round((perf_counter() - started_at) * 1000)


def _utc_timestamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
