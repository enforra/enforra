"""Guardrails for Google ADK tools: Enforra checks every refund before it happens.

The agent and the tool are real. A script takes the place of the model, so this needs no API key.
"""

import asyncio
from pathlib import Path

from enforra import EnforraClient
from google.adk.agents import Agent
from google.adk.runners import InMemoryRunner
from google.genai import types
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
    name="support_agent",
    # In your agent, this is a real model.
    model=ScriptedModel(
        steps=[
            ("refund_customer", {"amount": 20}),
            ("refund_customer", {"amount": 5000}),
            "Done.",
        ]
    ),
    tools=[refund_customer],
)


async def main() -> None:
    runner = InMemoryRunner(
        agent=agent,
        app_name="refund_demo",
    )

    session = await runner.session_service.create_session(
        app_name="refund_demo",
        user_id="customer",
    )

    message = types.Content(
        role="user",
        parts=[types.Part(text="Please refund my order.")],
    )

    async for event in runner.run_async(
        user_id="customer",
        session_id=session.id,
        new_message=message,
    ):
        for call in event.get_function_calls():
            print(f"\nThe agent calls {call.name} with {call.args}")

        for response in event.get_function_responses():
            print(f"  {response.response['result']}")


if __name__ == "__main__":
    asyncio.run(main())
