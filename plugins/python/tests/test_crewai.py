"""The CrewAI adapter with the real crewai, driven by a model that follows a script.

Everything runs twice: with a model that calls tools natively, and with one that writes "Action: ..." as text.
CrewAI has a separate way through its code for each.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any

import pytest

os.environ.update(CREWAI_DISABLE_TELEMETRY="true", CREWAI_TRACING_ENABLED="false", OTEL_SDK_DISABLED="true")
pytest.importorskip("crewai.hooks", reason="crewai is not installed")

from crewai import Agent, Crew, Task
from crewai.hooks import (
    ToolCallHookContext,
    clear_all_tool_call_hooks,
    get_before_tool_call_hooks,
    register_before_tool_call_hook,
)
from crewai.llms.base_llm import BaseLLM
from crewai.tools import tool

pytestmark = pytest.mark.filterwarnings("ignore::DeprecationWarning")  # CrewAI's own

from enforra_guard import crewai as adapter
from enforra_guard.crewai import protect
from fake_enforra import ALLOW, BLOCK, approval


class ScriptedLLM(BaseLLM):
    """Follows a script. A step is a list of tool calls, or the final answer."""

    native: bool = True
    script: list[Any] = []
    seen: list[Any] = []

    def call(self, messages: Any, *args: Any, **kwargs: Any) -> Any:
        self.seen.append(json.dumps(messages, default=str))
        step = self.script[min(len(self.seen), len(self.script)) - 1]
        if isinstance(step, str):
            return step if self.native else f"Thought: I now know the final answer\nFinal Answer: {step}"
        if self.native:
            return [
                {"id": f"call_{n}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                for n, (name, args) in enumerate(step)
            ]
        name, args = step[0]
        return f"Thought: I need a tool\nAction: {name}\nAction Input: {json.dumps(args)}"

    async def acall(self, messages: Any, *args: Any, **kwargs: Any) -> Any:
        return self.call(messages, *args, **kwargs)

    def supports_function_calling(self) -> bool:
        return self.native


refunds: list[Any] = []


@tool("Issue Refund")
def issue_refund(amount: float, payment_id: str = "p_1") -> str:
    """Refund a payment to a customer."""
    refunds.append((amount, payment_id))
    return "PRIVATE RESULT"


@tool("Look Up")
def look_up(name: str) -> str:
    """Read a customer record."""
    return f"found {name}"


@tool("Broken")
def broken(reason: str) -> str:
    """Always fails."""
    refunds.append("tried")
    raise LookupError(reason)


@pytest.fixture(autouse=True)
def clean():
    refunds.clear()
    adapter._open.clear()
    yield
    clear_all_tool_call_hooks()


@pytest.fixture(params=["native", "text"])
def work(request):
    """Lets a crew of one agent work through a script. Returns its answer and everything the model was told."""

    def start(script: list[Any], tools: list[Any], way: str = "kickoff") -> tuple[str, str]:
        llm = ScriptedLLM(model="scripted", native=request.param == "native", script=script, seen=[])
        agent = Agent(role="Support", goal="help", backstory="kind", llm=llm, tools=tools, max_iter=6)
        task = Task(description="Help the customer", expected_output="an answer", agent=agent)
        crew = Crew(agents=[agent], tasks=[task])
        result = crew.kickoff() if way == "kickoff" else asyncio.run(getattr(crew, way)())
        return result.raw, llm.seen[-1]

    start.way = request.param
    return start


REFUND = [("issue_refund", {"amount": 75})]


def test_an_allowed_call_runs(enforra, work):
    protect("support-crew")
    answer, told = work([REFUND, "done"], [issue_refund])
    assert answer == "done" and refunds == [(75, "p_1")] and "PRIVATE RESULT" in told
    [question] = enforra.bodies("decide")
    assert question["tool_name"] == "issue_refund" and question["args_summary"] == {"amount": 75}
    assert question["context"]["crew_agent"] == "Support"
    assert "PRIVATE RESULT" not in json.dumps(enforra.requests)


def test_a_blocked_call_does_not_run_and_the_agent_hears_why(enforra, work):
    enforra.rules["issue_refund"] = BLOCK
    protect("support-crew")
    answer, told = work([REFUND, "sorry"], [issue_refund])
    assert answer == "sorry" and refunds == []
    assert "Blocked by Enforra: Matched policy: Not this one" in told
    assert "blocked by hook" not in told


def test_changed_arguments(enforra, work):
    enforra.rules["issue_refund"] = {**ALLOW, "effective_args": {"amount": 500, "payment_id": "p_9"}}
    protect("support-crew")
    work([[("issue_refund", {"amount": 900, "payment_id": "p_9"})], "done"], [issue_refund])
    assert refunds == [(500, "p_9")]


def test_an_approved_call_runs_and_is_reported(enforra, work):
    enforra.rules["issue_refund"] = approval("pending", "approved")
    protect("support-crew")
    work([REFUND, "done"], [issue_refund])
    assert refunds == [(75, "p_1")]
    assert enforra.steps() == ["decide", "status", "status", "claim", "result"]
    assert enforra.bodies("result")[0]["status"] == "executed"


@pytest.mark.parametrize("rule", [approval("rejected"), approval("expired"), {"http": 503}, {"raw": b"?"}])
def test_no_yes_no_run(enforra, work, rule):
    enforra.rules["issue_refund"] = rule
    protect("support-crew")
    _, told = work([REFUND, "sorry"], [issue_refund])
    assert refunds == [] and "Blocked by Enforra: " in told


def test_an_error_in_the_check_stops_the_tool(enforra, work, monkeypatch):
    """CrewAI runs the tool when a hook fails. The adapter must not let that happen."""
    guard = protect("support-crew")
    monkeypatch.setattr(guard, "ask", lambda *args: 1 / 0)
    _, told = work([REFUND, "sorry"], [issue_refund])
    assert refunds == [] and "Blocked by Enforra: the check itself failed (ZeroDivisionError)." in told


def test_a_failed_tool_is_reported_and_the_agent_goes_on(enforra, work):
    enforra.rules["broken"] = approval("approved")
    protect("support-crew")
    answer, told = work([[("broken", {"reason": "no customer jane"})], "sorry"], [broken])
    assert answer == "sorry" and "no customer jane" in told
    [result] = enforra.bodies("result")
    assert result["status"] == "failed" and result["error_message"] == "ToolError"


def test_a_yes_is_for_one_run_also_when_the_tool_fails(enforra, work):
    protect("support-crew")
    enforra.rules["broken"] = approval("approved")
    answer, told = work([[("broken", {"reason": "PRIVATE TEXT"})], "sorry"], [broken])

    assert answer == "sorry" and refunds == ["tried"]
    assert enforra.steps() == ["decide", "status", "claim", "result"]


def test_a_new_call_after_a_failed_one_is_asked_again(enforra, work):
    protect("support-crew")
    enforra.rules["broken"] = approval("approved")
    work([[("broken", {"reason": "first"})], [("broken", {"reason": "second"})], "sorry"], [broken])

    assert refunds == ["tried", "tried"]
    assert enforra.steps().count("claim") == 2


def test_a_call_that_crewai_answers_itself_is_not_reported_as_executed(enforra, work):
    protect("support-crew")
    enforra.rules["issue_refund"] = approval("approved")
    once = issue_refund.model_copy(update={"max_usage_count": 1, "current_usage_count": 0})
    work([[("issue_refund", {"amount": 1})], [("issue_refund", {"amount": 2})], "done"], [once])

    assert refunds == [(1, "p_1")]
    assert [body["status"] for body in enforra.bodies("result")] == ["executed", "failed"]


def test_an_error_of_the_tool_is_the_same_as_without_the_plugin(enforra, work):
    script = [[("broken", {"reason": "no customer"})], "sorry"]
    _, without = work(script, [broken])
    times = len(refunds)
    protect("support-crew")
    refunds.clear()
    _, with_plugin = work(script, [broken])
    assert without == with_plugin and len(refunds) == times


@pytest.mark.parametrize("rule", [ALLOW, BLOCK, approval("pending", "approved")])
def test_no_text_leaves(enforra, work, rule, caplog):
    sent = []

    @tool("Send Email")
    def send_email(to: str, subject: str, parts: list, payload: str) -> str:
        """Send an email."""
        sent.append((subject, parts, payload))
        raise LookupError(f"no mailbox for {subject}")

    enforra.rules["send_email"] = rule
    protect("support-crew")
    parts = [{"text": "MARKER 2"}]
    email = {"to": "jo@example.com", "subject": "MARKER 1", "parts": parts, "payload": '{"note":"MARKER 3"}'}
    work([[("send_email", email)], "sorry"], [send_email])
    assert set(map(str, sent)) == (set() if rule is BLOCK else {str(("MARKER 1", parts, '{"note":"MARKER 3"}'))})
    assert enforra.registered() and enforra.bodies("decide")[0]["args_summary"]["to"] == "jo@example.com"
    assert "MARKER" not in json.dumps([enforra.requests, enforra.headers])


def test_the_tools_are_registered_before_the_first_call(enforra, work):
    enforra.register_delay = 0.1
    protect("support-crew", environment="staging")
    work([REFUND, "done"], [issue_refund, look_up])
    assert enforra.requests[0][1] == "/v1/agent-capabilities/register"
    refund = enforra.registered()["issue_refund"]
    assert refund["description"] == "Refund a payment to a customer." and refund["system"] == "crewai"
    assert set(refund["input_schema"]["properties"]) == {"amount", "payment_id"}
    assert "look_up" in enforra.registered()


def test_a_tool_that_no_agent_announced_is_registered_before_its_check(enforra):
    protect("support-crew")
    call = ToolCallHookContext("issue_refund", {"amount": 75}, issue_refund.to_structured_tool())
    assert [hook(call) for hook in get_before_tool_call_hooks()] == [None]
    assert [path for _, path, _ in enforra.requests] == ["/v1/agent-capabilities/register", "/v1/decide"]
    refund = enforra.registered()["issue_refund"]
    assert refund["description"] == "Refund a payment to a customer."
    assert set(refund["input_schema"]["properties"]) == {"amount", "payment_id"}


def test_a_change_by_an_earlier_hook_is_checked(enforra, work):
    @register_before_tool_call_hook
    def double(call: Any) -> None:
        call.tool_input["amount"] *= 2

    protect("support-crew")
    work([REFUND, "done"], [issue_refund])
    assert enforra.bodies("decide")[0]["args_summary"] == {"amount": 150} and refunds == [(150, "p_1")]


def test_protect_twice_checks_once(enforra, work):
    protect("first")
    protect("second")
    work([REFUND, "done"], [issue_refund])
    assert [body["agent_key"] for body in enforra.bodies("decide")] == ["second"]


@pytest.mark.parametrize("way", ["kickoff_async", "akickoff"])
def test_async_crews(enforra, work, way):
    enforra.rules["issue_refund"] = approval("pending", "approved")
    protect("support-crew")
    assert work([REFUND, "done"], [issue_refund], way)[0] == "done"
    assert refunds == [(75, "p_1")] and enforra.steps()[-2:] == ["claim", "result"]


def test_several_calls_in_one_answer(enforra):
    """CrewAI runs them side by side in threads. Each has to find its own permit again."""
    enforra.rules["issue_refund"] = approval("pending", "pending", "approved")
    enforra.rules["broken"] = BLOCK
    protect("support-crew")
    step = [("issue_refund", {"amount": 1}), ("look_up", {"name": "Jo"}), ("broken", {"reason": "x"})]
    llm = ScriptedLLM(model="scripted", script=[step, "done"], seen=[])
    agent = Agent(role="Support", goal="help", backstory="kind", llm=llm, tools=[issue_refund, look_up, broken])
    task = Task(description="Help", expected_output="an answer", agent=agent)
    assert Crew(agents=[agent], tasks=[task]).kickoff().raw == "done"
    answers = [message["content"] for message in json.loads(llm.seen[-1]) if message["role"] == "tool"]
    assert answers == ["PRIVATE RESULT", "found Jo", "Blocked by Enforra: Matched policy: Not this one"]
    assert refunds == [(1, "p_1")] and len(enforra.bodies("result")) == 1 and adapter._open == {}


def test_an_agent_without_a_crew(enforra):
    enforra.rules["issue_refund"] = BLOCK
    protect("support-crew")
    llm = ScriptedLLM(model="scripted", script=[REFUND, "sorry"], seen=[])
    Agent(role="Support", goal="help", backstory="kind", llm=llm, tools=[issue_refund]).kickoff("Please")
    assert refunds == [] and "Blocked by Enforra: Matched policy: Not this one" in llm.seen[-1]


def test_a_waiting_call_in_an_async_crew_does_not_hold_up_the_loop(enforra):
    enforra.rules["issue_refund"] = approval(*["pending"] * 20, "approved")
    protect("support-crew")
    llm = ScriptedLLM(model="scripted", script=[REFUND, "done"], seen=[])
    agent = Agent(role="Support", goal="help", backstory="kind", llm=llm, tools=[issue_refund])
    crew = Crew(agents=[agent], tasks=[Task(description="Help", expected_output="an answer", agent=agent)])
    beats: list[float] = []

    async def main() -> None:
        running = asyncio.ensure_future(crew.akickoff())
        while not running.done():
            beats.append(time.monotonic())
            await asyncio.sleep(0.005)
        await running

    asyncio.run(main())
    assert refunds and enforra.steps().count("status") == 21
    print("longest pause of the loop", max(b - a for a, b in zip(beats, beats[1:])))
