"""Guardrails for Pydantic AI tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

import os

os.environ["PYDANTIC_AI_NO_BANNER"] = "1"
os.environ["PYDANTIC_AI_NO_VERSION_CHECK"] = "1"

from pathlib import Path

from enforra import EnforraClient
from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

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


answers = iter(
    [
        ModelResponse([ToolCallPart("refund_customer", {"amount": 20})]),
        ModelResponse([ToolCallPart("refund_customer", {"amount": 5000})]),
        ModelResponse([TextPart("Done.")]),
    ]
)


def scripted_model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
    """What a model answers when it wants to use the tool."""
    return next(answers)


# In your agent, this is a real model that knows the tool.
agent = Agent(FunctionModel(scripted_model), tools=[refund_customer])

result = agent.run_sync("Please refund my order.")

for message in result.all_messages():
    for part in message.parts:
        if isinstance(part, ToolCallPart):
            print(f"\nThe agent calls {part.tool_name} with {part.args}")
        elif isinstance(part, ToolReturnPart):
            print(f"  {part.content}")
