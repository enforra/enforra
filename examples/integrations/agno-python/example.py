"""Guardrails for Agno tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

from pathlib import Path

from agno.agent import Agent
from enforra import EnforraClient
from scripted_model import ScriptedModel

here = Path(__file__).resolve().parent
enforra = EnforraClient(
    policy_path=here / "policy.yaml",
    audit_path=here / ".enforra" / "audit.jsonl",
    agent="support-agent",
)


def pay_back(amount: float) -> str:
    """In your agent, this calls the payment provider."""
    return f"${amount:,.2f} refunded"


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
    # In your agent, this is a real model.
    model=ScriptedModel(("refund_customer", {"amount": 20}), ("refund_customer", {"amount": 5000}), "Done."),
    tools=[refund_customer],
    telemetry=False,  # so that Agno sends no usage data to its makers
)

result = agent.run("Please refund my order.")

for call in result.tools or []:
    print(f"\nThe agent calls {call.tool_name} with {call.tool_args}")
    print(f"  {call.result}")
