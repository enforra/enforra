"""`@client.tool()`, the decorator that checks every call of a function."""

from __future__ import annotations

import inspect
import json
import pickle
import warnings
from pathlib import Path
from typing import Any

import pytest

from enforra import EnforraClient, ToolCallStopped, ToolExecutionResult

POLICY = """
version: 1
policies:
  - id: small
    match: {tool: refund}
    conditions: [{field: args.amount, operator: lte, value: 50}, {field: args.currency, operator: eq, value: EUR}]
    decision: allow
  - {id: ask, match: {tool: refund}, decision: require_approval}
  - {id: other-name, match: {tool: stripe.refund}, decision: log_only}
"""


@pytest.fixture
def client(tmp_path: Path) -> EnforraClient:
    return EnforraClient(policy=POLICY, audit_path=tmp_path / "audit.jsonl", agent="support")


def events(client: EnforraClient) -> list[dict[str, Any]]:
    return [json.loads(line) for line in client.audit_logger.path.read_text().splitlines()]


class BrokenLog:
    """Writes the first `works` events, and then the disk is full."""

    def __init__(self, works: int) -> None:
        self.works = works

    def append(self, event: Any) -> Any:
        self.works -= 1
        if self.works < 0:
            raise OSError("disk full")
        return event


def test_the_rules_know_the_function_by_its_name_or_by_another_one(client: EnforraClient) -> None:
    def refund(amount: float, currency: str = "EUR") -> str:
        return f"{amount} {currency}"

    assert client.tool()(refund)(20) == "20 EUR"
    assert client.tool("stripe.refund")(refund)(2000, "USD") == "2000 USD"
    assert [(event["tool_name"], event["decision"]) for event in events(client)] == [
        ("refund", "allow"),
        ("refund", "allow"),
        ("stripe.refund", "log_only"),
        ("stripe.refund", "log_only"),
    ]


def test_the_rules_see_all_arguments_by_name(client: EnforraClient) -> None:
    @client.tool("stripe.refund")
    def refund(amount: float, /, reason: str, *, currency: str = "EUR") -> tuple[float, str, str]:
        return amount, reason, currency

    assert refund(20, "late") == (20, "late", "EUR")
    assert refund(30, currency="USD", reason="broken") == (30, "broken", "USD")
    assert [event["args_redacted"] for event in events(client)][1::2] == [
        {"amount": 20, "reason": "late", "currency": "EUR"},
        {"amount": 30, "reason": "broken", "currency": "USD"},
    ]


def test_a_call_with_wrong_arguments_fails_as_without_the_decorator(client: EnforraClient) -> None:
    @client.tool()
    def refund(amount: float) -> None: ...

    with pytest.raises(TypeError, match="amount"):
        refund()  # type: ignore[call-arg]
    assert not client.audit_logger.path.exists()


def test_the_caller_gets_the_error_of_the_function(client: EnforraClient) -> None:
    problem = LookupError("no such customer")

    @client.tool("stripe.refund")
    def refund() -> None:
        raise problem

    with pytest.raises(LookupError) as error:
        refund()
    assert error.value is problem
    assert [event["status"] for event in events(client)] == ["decision_logged", "failed"]


@pytest.mark.parametrize("arguments", [{"amount": 75}, {"amount": 20, "currency": "USD"}, {"amount": "20"}])
def test_a_stopped_function_does_not_run(client: EnforraClient, arguments: dict[str, Any]) -> None:
    ran = []

    @client.tool()
    def refund(amount: float, currency: str = "EUR") -> None:
        ran.append(amount)

    with pytest.raises(ToolCallStopped) as stopped:
        refund(**arguments)
    assert ran == []
    call = stopped.value.call
    assert isinstance(call, ToolExecutionResult)
    assert (call.decision, call.status, call.matched_policy_id) == ("require_approval", "pending_approval", "ask")
    assert str(stopped.value) == "refund did not run: require_approval, matched policy ask"


def test_a_stopped_call_can_give_an_answer_in_place_of_the_exception(client: EnforraClient) -> None:
    ran = []

    @client.tool(when_stopped=lambda call: f"Stopped: {call.decision}, {call.reason}")
    def refund(amount: float, currency: str = "EUR") -> str:
        ran.append(amount)
        return "done"

    assert refund(75) == "Stopped: require_approval, matched policy ask"
    assert ran == []
    assert refund(20) == "done"


def test_a_function_does_not_run_when_nobody_can_write_down_that_it_was_allowed(client: EnforraClient) -> None:
    client.audit_logger = BrokenLog(0)  # type: ignore[assignment]
    ran = []

    @client.tool("stripe.refund")
    def refund() -> None:
        ran.append(1)

    with pytest.raises(ToolCallStopped, match="the audit log could not be written") as stopped:
        refund()
    assert ran == []
    assert stopped.value.call.audit_failed


def test_a_gap_in_the_log_gives_a_warning_and_the_result(client: EnforraClient) -> None:
    client.audit_logger = BrokenLog(1)  # type: ignore[assignment]

    @client.tool("stripe.refund", when_stopped=lambda call: "stopped")
    def refund() -> str:
        return "done"

    with pytest.warns(RuntimeWarning, match="stripe.refund has run, but the audit log") as caught:
        assert refund() == "done"
    assert caught[0].filename == __file__


def test_a_gap_in_the_log_does_not_hide_the_error_of_the_function(client: EnforraClient) -> None:
    client.audit_logger = BrokenLog(1)  # type: ignore[assignment]

    @client.tool("stripe.refund")
    def refund() -> None:
        raise LookupError("no such customer")

    with pytest.warns(RuntimeWarning, match="audit log"), pytest.raises(LookupError):
        refund()


def test_it_still_looks_like_the_function(client: EnforraClient) -> None:
    def refund(amount: float, currency: str = "EUR") -> str:
        """Pays money back."""
        return ""

    checked = client.tool("stripe.refund")(refund)
    assert (checked.__name__, checked.__doc__) == ("refund", "Pays money back.")
    assert inspect.signature(checked) == inspect.signature(refund)


def test_refuses_async_functions_at_once(client: EnforraClient) -> None:
    async def refund() -> None: ...

    async def refunds() -> Any:
        yield 1

    for function in (refund, refunds):
        with pytest.raises(TypeError, match="Use arun_tool"):
            client.tool()(function)


def test_refuses_functions_that_take_any_arguments_at_once(client: EnforraClient) -> None:
    def many(*amounts: float) -> None: ...

    def named(**options: str) -> None: ...

    for function, name in ((many, r"\*amounts"), (named, r"\*\*options")):
        with pytest.raises(TypeError, match=name):
            client.tool()(function)


def test_says_when_the_brackets_are_missing(client: EnforraClient) -> None:
    with pytest.raises(TypeError, match=r"@client.tool\(\)"):

        @client.tool  # type: ignore[arg-type]
        def refund() -> None: ...


def test_the_exception_can_be_sent_to_another_process(client: EnforraClient) -> None:
    @client.tool()
    def refund(amount: float) -> None: ...

    with pytest.raises(ToolCallStopped) as stopped:
        refund(75)
    copy = pickle.loads(pickle.dumps(stopped.value))
    assert copy.call == stopped.value.call
    assert str(copy) == str(stopped.value)


def test_gives_no_warning_when_all_is_well(client: EnforraClient) -> None:
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        client.tool("stripe.refund")(lambda: None)()
