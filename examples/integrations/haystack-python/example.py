"""Guardrails for Haystack tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

import os
from pathlib import Path

# Haystack reads this when it is imported. Without it, it writes a user ID into your home folder and sends usage data.
os.environ["HAYSTACK_TELEMETRY_ENABLED"] = "false"

from enforra import EnforraClient
from haystack.components.agents import Agent
from haystack.components.generators.chat import MockChatGenerator
from haystack.dataclasses import ChatMessage, ToolCall
from haystack.tools import tool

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


def wants_refund(amount: float) -> ChatMessage:
    """What a model answers when it wants to use the tool."""
    call = ToolCall(tool_name="refund_customer", arguments={"amount": amount}, id=f"call_{amount}")
    return ChatMessage.from_assistant(tool_calls=[call])


agent = Agent(
    # In your agent, this is a real model.
    chat_generator=MockChatGenerator([wants_refund(20), wants_refund(5000), "Done."]),
    tools=[refund_customer],
)

result = agent.run(messages=[ChatMessage.from_user("Please refund my order.")])

for message in result["messages"]:
    for call in message.tool_calls:
        print(f"\nThe agent calls {call.tool_name} with {call.arguments}")
    for answer in message.tool_call_results:
        print(f"  {answer.result}")
