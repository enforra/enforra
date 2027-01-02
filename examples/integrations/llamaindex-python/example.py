"""Guardrails for LlamaIndex tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

import asyncio
from pathlib import Path
from typing import Any

from enforra import EnforraClient
from llama_index.core.agent import FunctionAgent
from llama_index.core.base.llms.types import ChatMessage, ToolCallBlock
from llama_index.core.llms import MockFunctionCallingLLM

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


def wants_refund(amount: float) -> ChatMessage:
    """What a model answers when it wants to use the tool."""
    call = ToolCallBlock(
        tool_call_id=f"call_{amount}", tool_name="refund_customer", tool_kwargs={"amount": amount}
    )
    return ChatMessage(role="assistant", blocks=[call])


script = iter([wants_refund(20), wants_refund(5000), ChatMessage(role="assistant", content="Done.")])


def next_step(messages: Any, **options: Any) -> ChatMessage:
    return next(script)


agent = FunctionAgent(
    tools=[refund_customer],
    # In your agent, this is a real model.
    llm=MockFunctionCallingLLM(response_generator=next_step),
)


async def main() -> None:
    result = await agent.run("Please refund my order.")
    for call in result.tool_calls:
        print(f"\nThe agent calls {call.tool_name} with {call.tool_kwargs}")
        print(f"  {call.tool_output.content}")


asyncio.run(main())
