"""Guardrails for smolagents tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

from pathlib import Path

from enforra import EnforraClient
from scripted_model import ScriptedModel
from smolagents import ActionStep, ToolCallingAgent, tool

here = Path(__file__).resolve().parent
enforra = EnforraClient(
    policy_path=here / "policy.yaml",
    audit_path=here / ".enforra" / "audit.jsonl",
    agent="support-agent",
)


def pay_back(amount: float) -> str:
    """In your agent, this calls the payment provider."""
    return f"${amount:,.2f} refunded"


@tool
def refund_customer(amount: float) -> str:
    """Refund an amount in dollars to the customer.

    Args:
        amount: The amount in dollars.
    """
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


agent = ToolCallingAgent(
    tools=[refund_customer],
    # In your agent, this is a real model.
    model=ScriptedModel(
        ("refund_customer", {"amount": 20}),
        ("refund_customer", {"amount": 5000}),
        ("final_answer", {"answer": "Done."}),
    ),
    verbosity_level=0,  # the example prints the calls itself
)

agent.run("Please refund my order.")

for step in agent.memory.steps:
    for call in getattr(step, "tool_calls", None) or []:
        if isinstance(step, ActionStep) and call.name == "refund_customer":
            print(f"\nThe agent calls {call.name} with {call.arguments}")
            print(f"  {step.observations}")
