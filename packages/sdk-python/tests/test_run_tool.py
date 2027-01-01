"""What run_tool tells when something goes wrong around the tool."""

from __future__ import annotations

import json
from datetime import datetime
from decimal import Decimal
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
"""


def client_in(folder: Path) -> EnforraClient:
    (folder / "policy.yaml").write_text(POLICY, encoding="utf-8")
    return EnforraClient(
        policy_path=folder / "policy.yaml", audit_path=folder / "audit.jsonl", agent="support"
    )


def events(folder: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in (folder / "audit.jsonl").read_text().splitlines()]


class BrokenLog:
    """Writes the first `works` events, and then the disk is full."""

    def __init__(self, works: int) -> None:
        self.works = works

    def append(self, event: Any) -> Any:
        self.works -= 1
        if self.works < 0:
            raise OSError("disk full")
        return event


@pytest.mark.parametrize(("tool", "status"), [("stop", "blocked"), ("ask", "pending_approval")])
def test_a_stopped_tool_stays_stopped_when_the_log_fails(tmp_path: Path, tool: str, status: str) -> None:
    client, ran = client_in(tmp_path), []
    client.audit_logger = BrokenLog(0)  # type: ignore[assignment]
    result = client.run_tool(tool_name=tool, args={}, handler=lambda: ran.append(1))

    assert (result.status, result.executed, result.ok, result.audit_failed) == (status, False, False, True)
    assert (result.error, ran) == ("disk full", [])
    assert result.reason == f"matched policy {tool}"


def test_a_tool_does_not_run_when_nobody_can_write_down_that_it_was_allowed(tmp_path: Path) -> None:
    client, ran = client_in(tmp_path), []
    client.audit_logger = BrokenLog(0)  # type: ignore[assignment]
    result = client.run_tool(tool_name="refund", args={}, handler=lambda: ran.append(1))

    assert (result.status, result.executed, result.ok, result.audit_failed) == ("failed", False, False, True)
    assert ran == []
    assert result.reason == (
        "no matching policy; default decision allow, but the tool did not run, "
        "because the audit log could not be written"
    )
    assert "disk full" not in result.reason
    assert result.error == "disk full"


def test_the_result_is_not_lost_when_the_log_fails_after_the_tool_ran(tmp_path: Path) -> None:
    client = client_in(tmp_path)
    client.audit_logger = BrokenLog(1)  # type: ignore[assignment]
    result = client.run_tool(tool_name="refund", args={}, handler=lambda: "ref_1")

    assert (result.result, result.executed, result.ok, result.audit_failed) == ("ref_1", True, False, True)
    assert result.error == "disk full"
    assert result.reason == "no matching policy; default decision allow"


def test_the_error_of_the_tool_stays_when_the_log_fails_as_well(tmp_path: Path) -> None:
    client = client_in(tmp_path)
    client.audit_logger = BrokenLog(1)  # type: ignore[assignment]
    result = client.run_tool(tool_name="refund", args={}, handler=lambda: 1 / 0)

    assert (result.error, result.executed, result.audit_failed) == ("division by zero", True, True)


def test_the_log_hides_a_password_in_an_error_and_the_caller_still_gets_it(tmp_path: Path) -> None:
    def fail() -> None:
        raise RuntimeError("login failed: password=hunter2")

    result = client_in(tmp_path).run_tool(tool_name="login", args={}, handler=fail)

    assert result.error == "login failed: password=hunter2"
    assert events(tmp_path)[-1]["error"] == "login failed: password=[REDACTED]"


def test_an_error_without_a_text_has_its_name(tmp_path: Path) -> None:
    def fail() -> None:
        raise TimeoutError

    result = client_in(tmp_path).run_tool(tool_name="refund", args={}, handler=fail)
    assert (result.ok, result.error) == (False, "TimeoutError")


def test_a_program_that_is_ended_leaves_a_trace(tmp_path: Path) -> None:
    def interrupted() -> None:
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        client_in(tmp_path).run_tool(tool_name="refund", args={}, handler=interrupted)
    assert [event["status"] for event in events(tmp_path)] == ["decision_logged", "failed"]


def test_arguments_can_be_dates_and_decimals(tmp_path: Path) -> None:
    args = {"at": datetime(2026, 12, 31), "amount": Decimal("10.50"), "by_id": {1: "a"}}
    result = client_in(tmp_path).run_tool(tool_name="refund", args=args, handler=lambda: "done")

    assert result.ok and not result.audit_failed
    assert events(tmp_path)[-1]["args_redacted"] == {
        "at": "2026-12-31T00:00:00",
        "amount": "10.50",
        "by_id": {"1": "a"},
    }


def test_says_that_it_does_not_wait_for_an_async_function(tmp_path: Path) -> None:
    async def refund() -> str:
        return "ref_1"

    with pytest.warns(RuntimeWarning, match="does not wait for async functions"):
        result = client_in(tmp_path).run_tool(tool_name="refund", args={}, handler=refund)
    assert result.result is not None
    result.result.close()  # type: ignore[attr-defined]


def test_the_log_stays_in_its_folder_when_the_program_goes_to_another_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "policy.yaml").write_text(POLICY, encoding="utf-8")
    (tmp_path / "other").mkdir()
    monkeypatch.chdir(tmp_path)
    client = EnforraClient(policy_path="policy.yaml", audit_path="audit.jsonl", agent="support")
    client.run_tool(tool_name="refund", args={}, handler=lambda: 1)
    monkeypatch.chdir(tmp_path / "other")
    client.run_tool(tool_name="refund", args={}, handler=lambda: 1)

    assert len(events(tmp_path)) == 4
    assert list((tmp_path / "other").iterdir()) == []
