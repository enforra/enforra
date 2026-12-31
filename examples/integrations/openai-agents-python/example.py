"""Guardrails for OpenAI Agents SDK tools: Enforra checks every refund before it happens.

The agent, the runner and the tool are real. A script takes the place of the model, so this needs no API key.
"""

from pathlib import Path

from agents import Agent, Runner, function_tool, set_tracing_disabled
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


@function_tool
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
    name="Support agent",
    tools=[refund_customer],
    # In your agent, this is a real model.
    model=ScriptedModel(("refund_customer", {"amount": 20}), ("refund_customer", {"amount": 5000}), "Done."),
)

set_tracing_disabled(True)  # so that the SDK sends no traces to OpenAI
result = Runner.run_sync(agent, "Please refund my order.")

for item in result.to_input_list():
    if item.get("type") == "function_call":
        print(f"\nThe agent calls {item['name']} with {item['arguments']}")
    elif item.get("type") == "function_call_output":
        print(f"  {item['output']}")
