"""Guardrails for CrewAI tools: Enforra checks every refund before it happens.

The crew, the agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

import os
from pathlib import Path

# CrewAI reads these when it is imported. Without them, it sends usage data and asks whether you want to see a trace.
os.environ["CREWAI_DISABLE_TELEMETRY"] = "true"
os.environ["CREWAI_TRACING_ENABLED"] = "false"

from crewai import Agent, Crew, Task
from crewai.tools import tool
from enforra import EnforraClient
from scripted_model import ScriptedModel

here = Path(__file__).resolve().parent
enforra = EnforraClient(
    policy_path=here / "policy.yaml",
    audit_path=here / ".enforra" / "audit.jsonl",
    agent="support-agent",
)


def pay_back(amount: float) -> str:
    """In your crew, this calls the payment provider."""
    return f"${amount:,.2f} refunded"


@tool
def refund_customer(amount: float) -> str:
    """Refund an amount in dollars to the customer."""
    call = enforra.run_tool(
        tool_name="refund_customer",
        args={"amount": amount},
        handler=lambda: pay_back(amount),  # only runs when policy.yaml allows it
    )
    if call.ok:
        return call.result
    if call.executed:
        return f"The refund ran into an error. Do not repeat it: {call.error}"
    return f"Stopped by Enforra: {call.decision}, {call.reason}"


agent = Agent(
    role="Support agent",
    goal="Help customers",
    backstory="You work for a small shop.",
    tools=[refund_customer],
    # In your crew, this is a real model.
    llm=ScriptedModel(
        model="scripted",
        steps=[("refund_customer", {"amount": 20}), ("refund_customer", {"amount": 5000}), "Done."],
    ),
)
task = Task(description="Refund the order of the customer.", expected_output="A short answer.", agent=agent)

result = Crew(agents=[agent], tasks=[task]).kickoff()

for message in result.tasks_output[0].messages:
    for call in message.get("tool_calls") or []:
        print(f"\nThe agent calls {call['function']['name']} with {call['function']['arguments']}")
    if message["role"] == "tool":
        print(f"  {message['content']}")
