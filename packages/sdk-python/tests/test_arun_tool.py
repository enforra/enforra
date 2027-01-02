"""arun_tool waits for a tool that is an async function. Otherwise it does the same as run_tool."""

from __future__ import annotations

import asyncio
import json
import warnings
from pathlib import Path
from typing import Any

import pytest

from enforra import EnforraClient

POLICY = """
version: 1
defaults:
  decision: allow
policies:
  - {id: stop, match: {tool: stop}, decision: block}
  - {id: ask, match: {tool: ask}, decision: require_approval}
  - {id: note, match: {tool: note}, decision: log_only}
"""


def client_in(folder: Path, policy: str = POLICY) -> EnforraClient:
    return EnforraClient(policy=policy, audit_path=folder / "audit.jsonl", agent="support")


def events(folder: Path) -> list[dict[str, Any]]:
    log = folder / "audit.jsonl"
    return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def statuses(folder: Path) -> list[str]:
    return [event["status"] for event in events(folder)]


class BrokenLog:
    """Writes the first `works` events, and then the disk is full."""

    def __init__(self, works: int) -> None:
        self.works = works

    def append(self, event: Any) -> Any:
        self.works -= 1
        if self.works < 0:
            raise OSError("disk full")
        return event


@pytest.mark.parametrize(
    ("tool", "decision", "status", "logged"),
    [
        ("refund", "allow", "executed", ["decision_logged", "executed"]),
        ("note", "log_only", "logged", ["decision_logged", "logged"]),
        ("ask", "require_approval", "pending_approval", ["pending_approval"]),
        ("stop", "block", "blocked", ["blocked"]),
    ],
)
def test_each_decision(tmp_path: Path, tool: str, decision: str, status: str, logged: list[str]) -> None:
    ran = []

    async def handler() -> str:
        await asyncio.sleep(0)
        ran.append(tool)
        return "ref_1"

    result = asyncio.run(client_in(tmp_path).arun_tool(tool_name=tool, args={}, handler=handler))

    runs = decision in ("allow", "log_only")
    assert (result.decision, result.status, result.ok, result.executed) == (decision, status, runs, runs)
    assert (result.result, ran) == (("ref_1", [tool]) if runs else (None, []))
    assert statuses(tmp_path) == logged


def test_the_second_event_is_written_when_the_tool_is_done(tmp_path: Path) -> None:
    seen = []

    async def handler() -> None:
        await asyncio.sleep(0.05)
        seen.extend(statuses(tmp_path))

    asyncio.run(client_in(tmp_path).arun_tool(tool_name="refund", args={}, handler=handler))

    assert seen == ["decision_logged"]
    assert statuses(tmp_path) == ["decision_logged", "executed"]
    assert events(tmp_path)[-1]["duration_ms"] >= 40


def test_a_tool_that_fails_after_its_first_await(tmp_path: Path) -> None:
    async def handler() -> None:
        await asyncio.sleep(0)
        raise RuntimeError("the bank said no")

    result = asyncio.run(client_in(tmp_path).arun_tool(tool_name="refund", args={}, handler=handler))

    assert (result.ok, result.executed, result.status) == (False, True, "failed")
    assert result.error == "the bank said no"
    assert statuses(tmp_path) == ["decision_logged", "failed"]
    assert events(tmp_path)[-1]["error"] == "the bank said no"


def test_a_timeout_ends_the_tool_and_leaves_a_trace(tmp_path: Path) -> None:
    done = []

    async def handler() -> None:
        await asyncio.sleep(60)
        done.append(1)

    async def agent() -> None:
        call = client_in(tmp_path).arun_tool(tool_name="refund", args={}, handler=handler)
        await asyncio.wait_for(call, timeout=0.05)

    with pytest.raises(asyncio.TimeoutError):
        asyncio.run(agent())
    assert done == []
    assert statuses(tmp_path) == ["decision_logged", "failed"]
    assert events(tmp_path)[-1]["error"] == "CancelledError"


def test_observe_mode_runs_a_tool_that_the_policy_would_block(tmp_path: Path) -> None:
    async def handler() -> str:
        return "ref_1"

    client = client_in(tmp_path, POLICY + "mode: observe\n")
    result = asyncio.run(client.arun_tool(tool_name="stop", args={}, handler=handler))

    assert (result.decision, result.observed_decision, result.observe_mode) == ("allow", "block", True)
    assert (result.ok, result.result) == (True, "ref_1")
    assert [event["observed_decision"] for event in events(tmp_path)] == ["block", "block"]


def test_a_tool_does_not_run_when_nobody_can_write_down_that_it_was_allowed(tmp_path: Path) -> None:
    ran = []

    async def handler() -> None:
        ran.append(1)

    client = client_in(tmp_path)
    client.audit_logger = BrokenLog(0)  # type: ignore[assignment]
    result = asyncio.run(client.arun_tool(tool_name="refund", args={}, handler=handler))

    assert (result.status, result.executed, result.ok, result.audit_failed) == ("failed", False, False, True)
    assert (result.error, ran) == ("disk full", [])


def test_the_result_is_not_lost_when_the_log_fails_after_the_tool_ran(tmp_path: Path) -> None:
    async def handler() -> str:
        return "ref_1"

    client = client_in(tmp_path)
    client.audit_logger = BrokenLog(1)  # type: ignore[assignment]
    result = asyncio.run(client.arun_tool(tool_name="refund", args={}, handler=handler))

    assert (result.result, result.executed, result.ok, result.audit_failed) == ("ref_1", True, False, True)
    assert result.error == "disk full"


def test_many_calls_at_the_same_time(tmp_path: Path) -> None:
    count, running, most = 50, 0, 0

    async def pay_back(number: int) -> str:
        nonlocal running, most
        running += 1
        most = max(most, running)
        await asyncio.sleep(0.001 * (count - number))  # the first to start is the last to end
        running -= 1
        if number == 7:
            raise RuntimeError("no 7")
        return f"ref_{number}"

    async def agent() -> list[Any]:
        client = client_in(tmp_path)
        return await asyncio.gather(
            *(
                client.arun_tool(tool_name=f"refund_{i}", args={"number": i}, handler=lambda i=i: pay_back(i))
                for i in range(count)
            )
        )

    results = asyncio.run(agent())

    assert most > 1
    assert [result.result for result in results] == [None if i == 7 else f"ref_{i}" for i in range(count)]
    assert [i for i, result in enumerate(results) if not result.ok] == [7]
    for i in range(count):
        mine = [event for event in events(tmp_path) if event["tool_name"] == f"refund_{i}"]
        assert [event["status"] for event in mine] == ["decision_logged", "failed" if i == 7 else "executed"]
        assert [event["args_redacted"] for event in mine] == [{"number": i}] * 2


def test_a_forgotten_lambda_is_a_mistake_of_the_program(tmp_path: Path) -> None:
    async def pay_back(amount: int) -> None: ...

    with warnings.catch_warnings():
        warnings.simplefilter("error")  # and Python does not warn about a coroutine that nobody waited for
        with pytest.raises(TypeError, match="handler=lambda: my_tool"):
            call = client_in(tmp_path).arun_tool(tool_name="refund", args={}, handler=pay_back(20))  # type: ignore[arg-type]
            asyncio.run(call)
    assert events(tmp_path) == []


def test_a_tool_that_is_no_async_function_still_counts_as_done(tmp_path: Path) -> None:
    client = client_in(tmp_path)
    result = asyncio.run(client.arun_tool(tool_name="refund", args={}, handler=lambda: "ref_1"))  # type: ignore[arg-type,return-value]

    assert (result.ok, result.result) == (True, "ref_1")
    assert statuses(tmp_path) == ["decision_logged", "executed"]


def test_says_which_method_needs_an_agent(tmp_path: Path) -> None:
    client = EnforraClient(policy=POLICY, audit_path=tmp_path / "audit.jsonl")
    with pytest.raises(ValueError, match="per arun_tool call"):
        asyncio.run(client.arun_tool(tool_name="refund", args={}, handler=lambda: asyncio.sleep(0)))
    assert events(tmp_path) == []


def test_run_tool_names_arun_tool_in_its_warning(tmp_path: Path) -> None:
    async def refund() -> str:
        return "ref_1"

    with pytest.warns(RuntimeWarning, match="Use arun_tool"):
        result = client_in(tmp_path).run_tool(tool_name="refund", args={}, handler=refund)
    assert result.result is not None
    result.result.close()  # type: ignore[attr-defined]
