"""The core on its own, against the stand-in for the API. Most tests run twice: sync and async."""

from __future__ import annotations

import asyncio
import json
import logging
import ssl
import sys
import threading
import time

import pytest

from enforra_guard import Blocked, Guard, NoDecision, guard as guard_module
from fake_enforra import ALLOW, API_KEY, BLOCK, USED_UP_PROTECTED, USED_UP_WATCHING, FakeEnforra, approval


class Tool:
    """Remembers how it was called, and returns something that must never reach Enforra."""

    result = "PRIVATE RESULT"

    def __init__(self, error: Exception | None = None) -> None:
        self.calls: list[dict] = []
        self.error = error

    def __call__(self, args: dict) -> str:
        self.calls.append(args)
        if self.error:
            raise self.error
        return self.result


@pytest.fixture(params=["sync", "async"])
def run(request):
    """Runs one tool call through a guard, the sync way or the async way."""

    def sync_way(guard, name, args, tool, **more):
        return guard.run(name, args, tool, **more)

    def async_way(guard, name, args, tool, **more):
        async def execute(args):
            await asyncio.sleep(0)
            return tool(args)

        return asyncio.run(guard.arun(name, args, execute, **more))

    return sync_way if request.param == "sync" else async_way


# What Enforra decides ------------------------------------------------------------------------------------------------


def test_allow_runs_the_tool(enforra, run):
    tool = Tool()
    assert run(Guard("support-agent"), "issue_refund", {"amount": 75}, tool) == Tool.result
    assert tool.calls == [{"amount": 75}]
    assert enforra.steps() == ["decide"]


def test_what_is_sent(enforra, run):
    guard = Guard("support-agent", environment="staging", context={"team": "billing", "environment": "not this one"})
    run(guard, "issue_refund", {"amount": 75}, Tool(), context={"ticket": 7})
    assert enforra.bodies("decide") == [
        {
            "agent_key": "support-agent",
            "tool_name": "issue_refund",
            "args_summary": {"amount": 75},
            "context": {
                "team": "billing",
                "ticket": 7,
                "environment": "staging",
                "enforra_guard": {"version": 1, "placement": "execution_boundary"},
            },
        }
    ]
    assert enforra.headers[0]["authorization"] == f"Bearer {API_KEY}"
    assert enforra.headers[0]["x-enforra-constraint-version"] == "1"
    assert "urllib" not in enforra.headers[0]["user-agent"].lower()


def test_log_only_runs_the_tool(enforra, run):
    enforra.rules["issue_refund"] = {"decision": "log_only", "reason": "Watched"}
    assert run(Guard("a"), "issue_refund", {}, Tool()) == Tool.result


def test_block_stops_the_tool_and_says_why(enforra, run, caplog):
    enforra.rules["issue_refund"] = BLOCK
    tool = Tool()
    with pytest.raises(Blocked) as blocked:
        run(Guard("a"), "issue_refund", {"amount": 75}, tool)
    assert str(blocked.value) == "Blocked by Enforra: Matched policy: Not this one"
    assert not isinstance(blocked.value, NoDecision)
    assert tool.calls == []
    assert [record.getMessage() for record in caplog.records] == [
        "issue_refund: Blocked by Enforra: Matched policy: Not this one"
    ]


def test_the_reason_is_always_one_line(enforra, run):
    enforra.rules["issue_refund"] = {"decision": "block", "reason": "Two\nlines   and more " + "x" * 900}
    with pytest.raises(Blocked) as blocked:
        run(Guard("a"), "issue_refund", {}, Tool())
    assert "\n" not in str(blocked.value) and len(str(blocked.value)) < 540


def test_changed_arguments_reach_the_tool(enforra, run):
    enforra.rules["issue_refund"] = {**ALLOW, "effective_args": {"amount": 500, "currency": "usd"}}
    tool = Tool()
    run(Guard("a"), "issue_refund", {"amount": 900, "currency": "usd"}, tool)
    assert tool.calls == [{"amount": 500, "currency": "usd"}]


def test_only_the_changed_part_is_replaced(enforra, run):
    """JSON cannot carry every value. What Enforra did not change must reach the tool exactly as it was."""
    big = 12345678901234567890
    args = {"order": {"id": big, "amount": 900}, "people": [big, "b", "c"], "ratio": 1.0, "when": ("x", 1)}
    enforra.rules["issue_refund"] = {
        **ALLOW,
        "effective_args": {
            "order": {"id": str(big), "amount": 500},
            "people": [str(big), "b"],
            "ratio": 1,
            "when": ["x", 1],
        },
    }
    tool = Tool()
    run(Guard("a"), "issue_refund", args, tool)
    assert tool.calls == [
        {"order": {"id": big, "amount": 500}, "people": [big, "b"], "ratio": 1.0, "when": ("x", 1)}
    ]
    assert isinstance(tool.calls[0]["ratio"], float)


def test_an_argument_enforra_removed_does_not_reach_the_tool(enforra, run):
    enforra.rules["issue_refund"] = {**ALLOW, "effective_args": {"amount": 1}}
    tool = Tool()
    run(Guard("a"), "issue_refund", {"amount": 1, "note": "x"}, tool)
    assert tool.calls == [{"amount": 1}]


@pytest.mark.parametrize(
    "answer",
    [
        {"decision": "allow"},
        {"decision": "allow", "should_execute": "true"},
        {"should_execute": False},
        {"should_execute": True, "effective_args": "all of them"},
        {"decision": "require_approval", "should_execute": False, "runtime_event_id": "1"},
        {},
    ],
)
def test_an_unclear_answer_stops_the_tool(enforra, run, answer):
    enforra.rules["issue_refund"] = {"raw": json.dumps(answer).encode()}
    tool = Tool()
    with pytest.raises(Blocked):
        run(Guard("a"), "issue_refund", {}, tool)
    assert tool.calls == []


# A month without actions ---------------------------------------------------------------------------------------------


def warnings_about_the_month(caplog) -> int:
    return sum("actions of this month are used up" in record.getMessage() for record in caplog.records)


def test_a_used_up_month_is_told_once_where_enforra_only_watches(enforra, run, caplog):
    enforra.rules["issue_refund"] = USED_UP_WATCHING
    tool = Tool()
    for _ in range(3):  # a web server often makes a new guard for each request
        assert run(Guard("support-agent"), "issue_refund", {"amount": 75}, tool) == Tool.result
    assert len(tool.calls) == 3 and enforra.steps() == ["decide"] * 3
    assert warnings_about_the_month(caplog) == 1
    assert "your agent goes on, but Enforra neither checks nor records its calls" in caplog.text


def test_many_calls_at_once_tell_it_once_too(enforra, caplog):
    enforra.rules["issue_refund"] = USED_UP_WATCHING
    guard = Guard("a")
    threads = [threading.Thread(target=guard.run, args=("issue_refund", {}, Tool())) for _ in range(20)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert warnings_about_the_month(caplog) == 1


def test_it_is_told_again_for_another_key_and_in_another_month(enforra, monkeypatch, caplog):
    enforra.rules["issue_refund"] = USED_UP_WATCHING
    Guard("a").run("issue_refund", {}, Tool())
    Guard("a", api_key="another-key").run("issue_refund", {}, Tool())
    assert warnings_about_the_month(caplog) == 2
    monkeypatch.setattr(guard_module.time, "strftime", lambda *_: "another month")
    Guard("a").run("issue_refund", {}, Tool())
    assert warnings_about_the_month(caplog) == 3


def test_a_month_that_is_nearly_used_up_is_not_told(enforra, run, caplog):
    answer = {"decision": "allow", "should_execute": True, "runtime_event_id": "1", "quota_warning": True}
    enforra.rules["issue_refund"] = {"raw": json.dumps(answer).encode()}
    assert run(Guard("a"), "issue_refund", {}, Tool()) == Tool.result
    assert caplog.records == []


def test_a_used_up_month_stops_every_call_under_protection(enforra, run, caplog):
    enforra.rules["issue_refund"] = USED_UP_PROTECTED
    for _ in range(2):
        tool = Tool()
        with pytest.raises(Blocked, match="Monthly governed action quota exceeded"):
            run(Guard("a"), "issue_refund", {}, tool)
        assert tool.calls == []
    assert warnings_about_the_month(caplog) == 0


# Approvals -----------------------------------------------------------------------------------------------------------


def test_an_approved_call_runs_once_in_the_right_order(enforra, run, caplog):
    enforra.rules["issue_refund"] = approval("pending", "pending", "approved", effective_args={"amount": 500})
    tool = Tool()
    assert run(Guard("a"), "issue_refund", {"amount": 900}, tool) == Tool.result
    assert tool.calls == [{"amount": 500}]
    assert enforra.steps() == ["decide", "status", "status", "status", "claim", "result"]
    [claim], [result] = enforra.bodies("claim"), enforra.bodies("result")
    assert result == {"status": "executed", "approval_binding_digest": claim["approval_binding_digest"]}
    assert "Waiting up to 10 minutes for an answer in Enforra." in caplog.text


@pytest.mark.parametrize(
    ("rule", "text"),
    [
        (approval("pending", "rejected"), "a reviewer rejected this action."),
        (approval("pending", "expired"), "the request for approval expired before anyone answered."),
        (approval("approved", status_digest="0" * 64), "the approval belongs to another action."),
        (approval("approved", claim_http=409), "Approval has already been claimed for execution."),
        (approval("approved", claim_body={"claimed": False}), "the approval could not be used."),
    ],
)
def test_no_valid_approval_stops_the_tool(enforra, run, rule, text):
    enforra.rules["issue_refund"] = rule
    tool = Tool()
    with pytest.raises(Blocked, match="Blocked by Enforra: ") as blocked:
        run(Guard("a"), "issue_refund", {}, tool)
    assert text in str(blocked.value)
    assert tool.calls == []
    assert enforra.bodies("result") == []


def test_a_wrong_digest_is_never_claimed(enforra, run):
    enforra.rules["issue_refund"] = approval("approved", status_digest="0" * 64)
    with pytest.raises(Blocked):
        run(Guard("a"), "issue_refund", {}, Tool())
    assert "claim" not in enforra.steps()


def test_nobody_answers_in_time(enforra, run):
    enforra.rules["issue_refund"] = approval("pending")
    tool = Tool()
    with pytest.raises(Blocked, match="nobody approved this action within 0.1 seconds."):
        run(Guard("a", approval_timeout=0.1), "issue_refund", {}, tool)
    assert tool.calls == [] and "claim" not in enforra.steps()


def test_a_short_failure_while_waiting_does_not_end_the_wait(enforra, run):
    enforra.rules["issue_refund"] = approval("error", "pending", "error", "approved")
    assert run(Guard("a"), "issue_refund", {}, Tool()) == Tool.result


def test_a_long_failure_while_waiting_is_named(enforra, run):
    enforra.rules["issue_refund"] = approval("error")
    with pytest.raises(Blocked, match="Enforra answered 503: Not now"):
        run(Guard("a", approval_timeout=0.1), "issue_refund", {}, Tool())


# No decision ---------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("rule", "text"),
    [
        ({"http": 500}, "Enforra answered 500: Something went wrong"),
        ({"http": 503, "detail": "Not now"}, "Enforra answered 503: Not now"),
        ({"http": 401}, "Enforra did not accept the API key, check ENFORRA_API_KEY."),
        ({"http": 429, "detail": "Too many requests"}, "Enforra answered 429: Too many requests"),
        ({"raw": b"<html>hello</html>"}, "Enforra sent an answer that is not JSON."),
        ({"raw": b""}, "Enforra sent an answer that is not JSON."),
        ({"raw": b"\xff\xfe"}, "Enforra sent an answer that is not JSON."),
        ({"raw": b"[1, 2]"}, "Enforra sent an answer that could not be read."),
    ],
)
def test_without_a_decision_nothing_runs(enforra, run, rule, text):
    enforra.rules["issue_refund"] = rule
    tool = Tool()
    with pytest.raises(NoDecision) as blocked:
        run(Guard("a"), "issue_refund", {}, tool)
    assert str(blocked.value) == f"Blocked by Enforra: no decision, so the call did not run. {text}"
    assert tool.calls == []


def test_no_answer_in_time(enforra, run, monkeypatch):
    monkeypatch.setattr(guard_module, "REQUEST_TIMEOUT", 0.2)
    enforra.rules["issue_refund"] = {**ALLOW, "delay": 1}
    tool = Tool()
    with pytest.raises(NoDecision, match="Enforra did not answer within 0.2 seconds."):
        run(Guard("a"), "issue_refund", {}, tool)
    assert tool.calls == []


def test_nobody_listens(enforra, run, monkeypatch):
    monkeypatch.setenv("ENFORRA_API_BASE", "http://127.0.0.1:9")
    tool = Tool()
    with pytest.raises(NoDecision, match=r"Enforra could not be reached at http://127.0.0.1:9 \("):
        run(Guard("a"), "issue_refund", {}, tool)
    assert tool.calls == []


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_a_redirect_does_not_get_the_key(enforra, run, status):
    elsewhere = FakeEnforra()
    enforra.rules["issue_refund"] = {"http": status, "location": elsewhere.url + "/v1/decide"}
    with pytest.raises(NoDecision, match="check ENFORRA_API_BASE"):
        run(Guard("a"), "issue_refund", {}, Tool())
    assert elsewhere.requests == []
    elsewhere.close()


def test_arguments_that_are_too_large(enforra, run):
    tool = Tool()
    with pytest.raises(NoDecision, match="too large to check"):
        run(Guard("a"), "run_command", {"command": "x" * 140_000}, tool)
    assert tool.calls == [] and enforra.requests == []


def test_a_long_text_is_not_too_large_because_it_is_not_sent(enforra, run):
    tool = Tool()
    run(Guard("a"), "write_file", {"content": "x" * 140_000}, tool)
    assert tool.calls == [{"content": "x" * 140_000}]


# The tool itself -----------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("rule", [ALLOW, approval("approved")])
def test_an_error_of_the_tool_is_the_same_error(enforra, run, rule):
    enforra.rules["issue_refund"] = rule
    error = LookupError("no customer jane@example.com")
    with pytest.raises(LookupError) as raised:
        run(Guard("a"), "issue_refund", {}, Tool(error))
    assert raised.value is error


def test_a_failed_call_is_reported_without_its_text(enforra, run):
    enforra.rules["issue_refund"] = approval("approved")
    with pytest.raises(LookupError):
        run(Guard("a"), "issue_refund", {}, Tool(LookupError("no customer jane@example.com")))
    [result] = enforra.bodies("result")
    assert (result["status"], result["error_message"]) == ("failed", "LookupError")


def test_a_tool_that_returns_its_error(enforra, run):
    enforra.rules["issue_refund"] = approval("approved")
    assert run(Guard("a"), "issue_refund", {}, Tool(), failure=lambda result: "ToolError") == Tool.result
    assert enforra.bodies("result")[0]["status"] == "failed"


def test_the_result_of_the_tool_is_never_sent(enforra, run):
    enforra.rules["issue_refund"] = approval("approved")
    run(Guard("a"), "issue_refund", {}, Tool())
    run(Guard("a"), "look_up", {}, Tool())
    assert Tool.result not in json.dumps(enforra.requests)


def test_a_result_that_cannot_be_reported_is_not_lost(enforra, run, caplog):
    enforra.rules["issue_refund"] = approval("approved", result_http=500)
    assert run(Guard("a"), "issue_refund", {}, Tool()) == Tool.result
    assert "The approved call ran, but Enforra could not be told." in caplog.text


# Several calls at once -----------------------------------------------------------------------------------------------


def test_two_calls_at_once_in_threads(enforra):
    enforra.rules["slow"] = approval(*["pending"] * 20, "approved")
    guard, slow, fast, finished = Guard("a"), Tool(), Tool(), []
    waiting = threading.Thread(target=lambda: finished.append(guard.run("slow", {"n": 1}, slow)))
    waiting.start()
    guard.run("fast", {"n": 2}, fast)
    assert slow.calls == [] and fast.calls == [{"n": 2}]
    waiting.join(5)
    assert finished == [Tool.result] and slow.calls == [{"n": 1}]


def test_two_calls_at_once_in_one_loop(enforra):
    """Each waits for its own approval, and a waiting call does not hold up the loop."""
    enforra.rules["one"] = approval(*["pending"] * 10, "approved")
    enforra.rules["two"] = approval(*["pending"] * 10, "rejected")
    one, two, beats = Tool(), Tool(), []

    async def heartbeat():
        while True:
            beats.append(time.monotonic())
            await asyncio.sleep(0.005)

    async def main():
        guard, clock = Guard("a"), asyncio.ensure_future(heartbeat())
        answers = await asyncio.gather(
            guard.arun("one", {"n": 1}, one), guard.arun("two", {"n": 2}, two), return_exceptions=True
        )
        clock.cancel()
        return answers

    first, second = asyncio.run(main())
    assert first == Tool.result and one.calls == [{"n": 1}]
    assert isinstance(second, Blocked) and two.calls == []
    assert max(b - a for a, b in zip(beats, beats[1:])) < 0.5


def test_many_waiting_calls_do_not_hold_up_others(enforra):
    """More calls wait for a person than there are worker threads."""
    enforra.rules["waits"] = approval("pending")

    async def main():
        guard = Guard("a", approval_timeout=30)
        waiting = [asyncio.ensure_future(guard.arun("waits", {"n": n}, Tool())) for n in range(60)]
        await asyncio.sleep(0.3)
        started = time.monotonic()
        await guard.arun("fast", {}, Tool())
        took = time.monotonic() - started
        for task in waiting:
            task.cancel()
        await asyncio.gather(*waiting, return_exceptions=True)
        return took

    assert asyncio.run(main()) < 3


def test_a_cancelled_wait_never_runs_the_tool(enforra):
    enforra.rules["issue_refund"] = approval(*["pending"] * 20, "approved")
    tool = Tool()

    async def main():
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(Guard("a").arun("issue_refund", {}, tool), 0.1)
        await asyncio.sleep(0.5)

    asyncio.run(main())
    assert tool.calls == [] and "claim" not in enforra.steps()


def test_a_call_cancelled_while_it_runs_is_reported(enforra):
    enforra.rules["issue_refund"] = approval("approved")

    async def forever(args):
        await asyncio.sleep(60)

    async def main():
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(Guard("a").arun("issue_refund", {}, forever), 0.5)

    asyncio.run(main())
    assert enforra.bodies("result")[0]["error_message"] == "CancelledError"


@pytest.mark.parametrize("has_changed", [False, True])
@pytest.mark.parametrize("comes_first", ["the end", "the look"])
def test_a_call_cancelled_while_its_script_is_looked_at_again_is_reported_once(enforra, monkeypatch, has_changed, comes_first):
    enforra.rules["issue_refund"] = approval("approved")
    begins, ends = threading.Event(), threading.Event()
    guard, tool = Guard("a"), Tool()
    really = guard._stop_when_changed

    def look(permit):
        begins.set()
        ends.wait(5)
        if has_changed:
            guard.report(permit, "ScriptChanged")
            raise RuntimeError("changed")
        really(permit)

    monkeypatch.setattr(guard, "_stop_when_changed", look)

    async def main():
        call = asyncio.ensure_future(guard.arun("issue_refund", {}, tool))
        while not begins.is_set():
            await asyncio.sleep(0.005)
        if comes_first == "the look":
            ends.set()
            time.sleep(0.1)  # it is over by now, and the call has not heard of it yet
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        ends.set()
        await asyncio.sleep(0.3)

    asyncio.run(main())
    assert tool.calls == []
    assert [body["error_message"] for body in enforra.bodies("result")] == ["ScriptChanged" if has_changed else "CancelledError"]


# The tools of the agent ----------------------------------------------------------------------------------------------

REFUND = {"name": "issue refund!", "description": "x" * 2000, "input_schema": {"type": "object"}, "system": "shop"}


def test_tools_are_registered_once_and_before_the_first_decision(enforra):
    enforra.register_delay = 0.6
    guard = Guard("support-agent", environment="staging")
    started = time.monotonic()
    guard.register([REFUND])
    guard.register([REFUND])
    assert time.monotonic() - started < 0.5  # the agent does not wait for it
    guard.run("issue refund!", {}, Tool())
    guard.register([REFUND])
    assert [path for _, path, _ in enforra.requests] == ["/v1/agent-capabilities/register", "/v1/decide"]
    [body] = enforra.bodies("register")
    assert body["agent"] == {"key": "support-agent", "name": "support-agent", "environment": "staging"}
    assert body["tools"] == [
        {
            "name": "issue_refund_",
            "display_name": "issue refund!",
            "system": "shop",
            "description": "x" * 1024,
            "input_schema": {"type": "object"},
            "environment": "staging",
        }
    ]
    assert enforra.bodies("decide")[0]["tool_name"] == "issue_refund_"
    assert "replace_existing" not in body  # another process may have more tools of this agent


def test_a_failed_registration_stops_nothing_and_is_tried_again(enforra, caplog):
    enforra.register_http = 503
    guard = Guard("a")
    guard.register([REFUND])
    assert guard.run("issue refund!", {}, Tool()) == Tool.result
    assert "Enforra could not be told about the tools of a. Until that works, rules about a kind of action" in caplog.text
    assert "No room for more agents" in caplog.text
    asked = [path for _, path, _ in enforra.requests]
    assert asked == ["/v1/agent-capabilities/register", "/v1/agent-capabilities/register", "/v1/decide"]

    enforra.register_http = 200
    guard.run("issue refund!", {}, Tool())  # too early for a third time
    assert len(enforra.bodies("register")) == 2
    guard._try_again_at -= 60  # a minute later
    for _ in range(2):
        guard.run("issue refund!", {}, Tool())
    assert len(enforra.bodies("register")) == 3
    assert [tool["name"] for tool in enforra.bodies("register")[-1]["tools"]] == ["issue_refund_"]
    assert enforra.requests[-3][1] == "/v1/agent-capabilities/register"  # before the decision, not after


def test_a_registration_that_hangs_holds_up_the_first_call_for_5_seconds_at_most(enforra):
    enforra.register_delay = 60
    guard = Guard("a")
    guard.register([REFUND])
    started = time.monotonic()
    assert guard.run("issue refund!", {}, Tool()) == Tool.result
    assert 4 < time.monotonic() - started < 7


def test_many_tools_are_sent_in_parts(enforra):
    schema = {"type": "object", "description": "y" * 30_000}
    guard = Guard("a")
    guard.register([{"name": f"tool_{n}", "input_schema": schema} for n in range(10)])
    guard.register([{"name": "huge", "input_schema": {"description": "y" * 200_000}}])
    guard.run("tool_1", {}, Tool())
    assert len(enforra.registered()) == 11
    assert enforra.registered()["huge"]["input_schema"] is None
    assert all(len(json.dumps(body)) < 128 * 1024 for body in enforra.bodies("register"))


def test_long_tool_names_stay_different(enforra):
    guard = Guard("a")
    guard.run("n" * 200 + "1", {}, Tool())
    guard.run("n" * 200 + "2", {}, Tool())
    names = [body["tool_name"] for body in enforra.bodies("decide")]
    assert len(set(names)) == 2 and all(len(name) <= 128 for name in names)


# Settings and secrets ------------------------------------------------------------------------------------------------


def test_hidden_arguments_stay_here(enforra, run):
    enforra.rules["write_file"] = approval("approved")
    tool = Tool()
    run(Guard("a", hide=["content"]), "write_file", {"path": "a.txt", "content": "very private"}, tool)
    assert tool.calls == [{"path": "a.txt", "content": "very private"}]
    sent = enforra.bodies("decide")[0]["args_summary"]
    assert sent["path"] == "a.txt" and sent["content"].startswith("[hidden: 12 characters, fingerprint ")
    assert "very private" not in json.dumps(enforra.requests)


def test_without_the_key_nobody_can_guess_a_hidden_value_from_its_fingerprint(enforra):
    for key in (API_KEY, API_KEY, "another-key"):
        Guard("a", api_key=key, hide=["content"]).run("write_file", {"content": "yes"}, Tool())
    first, same, other = (body["args_summary"]["content"] for body in enforra.bodies("decide"))
    assert first == same != other


def test_settings_come_from_the_environment(enforra, monkeypatch):
    monkeypatch.setenv("ENFORRA_AGENT_KEY", "from-env")
    monkeypatch.setenv("ENFORRA_AGENT_ENVIRONMENT", "production")
    monkeypatch.setenv("ENFORRA_APPROVAL_WAIT_SECONDS", "90")
    guard = Guard()
    assert (guard.agent_key, guard.environment, guard.approval_timeout) == ("from-env", "production", 90)
    assert Guard("given", environment="staging").agent_key == "given"
    monkeypatch.delenv("ENFORRA_API_BASE")
    assert Guard().api_base == "https://api.enforra.com"


@pytest.mark.parametrize(
    ("name", "value", "text"),
    [
        ("ENFORRA_API_KEY", "", "ENFORRA_API_KEY is missing"),
        ("ENFORRA_API_KEY", "enf cloud SECRET", "not an API key"),
        ("ENFORRA_AGENT_KEY", "", 'agent_key="support-agent"'),
        ("ENFORRA_AGENT_KEY", "support agent", 'agent_key="support-agent"'),
        ("ENFORRA_API_BASE", "api.enforra.com", "https://api.enforra.com"),
        ("ENFORRA_APPROVAL_WAIT_SECONDS", "soon", "number of seconds"),
    ],
)
def test_wrong_settings_are_named_at_the_start(enforra, monkeypatch, name, value, text):
    monkeypatch.setenv("ENFORRA_AGENT_KEY", "a")
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError) as error:
        Guard()
    assert text in str(error.value) and "SECRET" not in str(error.value)


class Certificates:
    """Stands in for the certificates that Python found by itself."""

    def __init__(self, count: int) -> None:
        self.count = count
        self.loaded: list[str] = []

    def cert_store_stats(self) -> dict[str, int]:
        return {"x509_ca": self.count}

    def load_verify_locations(self, file: str) -> None:
        self.loaded.append(file)


@pytest.mark.parametrize(
    ("platform", "count", "loaded"), [("darwin", 0, ["/etc/ssl/cert.pem"]), ("darwin", 128, []), ("linux", 0, [])]
)
def test_a_mac_whose_python_has_no_certificates_uses_those_of_macos(monkeypatch, platform, count, loaded):
    found = Certificates(count)
    monkeypatch.setattr(ssl, "create_default_context", lambda: found)
    monkeypatch.setitem(sys.modules, "certifi", None)  # it only comes along with a framework
    monkeypatch.setattr(sys, "platform", platform)
    assert guard_module._certificates() is found
    assert found.loaded == loaded


@pytest.mark.parametrize("error", [FileNotFoundError(), PermissionError(), ssl.SSLError("no certificate found")])
def test_without_any_certificates_the_connection_is_still_checked(monkeypatch, error):
    def fail(_file):
        raise error

    found = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)  # as Python makes it when it finds none
    monkeypatch.setattr(found, "load_verify_locations", fail)
    monkeypatch.setattr(ssl, "create_default_context", lambda: found)
    monkeypatch.setitem(sys.modules, "certifi", None)
    monkeypatch.setattr(sys, "platform", "darwin")
    assert guard_module._certificates() is found
    assert found.verify_mode is ssl.CERT_REQUIRED and found.check_hostname


def test_the_key_never_shows(enforra, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    monkeypatch.setenv("ENFORRA_API_KEY", API_KEY + "\n")
    guard = Guard("a")
    seen = [repr(guard), str(vars(guard).keys())]
    for rule in ({"http": 401}, {"http": 500}, {"raw": b"no"}, BLOCK, approval("approved", claim_http=409)):
        enforra.rules["issue_refund"] = rule
        with pytest.raises(Blocked) as blocked:
            guard.run("issue_refund", {}, Tool())
        seen += [str(blocked.value), repr(blocked.value)]
    assert API_KEY not in "".join(seen) + caplog.text
    assert enforra.headers[0]["authorization"] == f"Bearer {API_KEY}"
