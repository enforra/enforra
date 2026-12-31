"""Guardrails for LangGraph tools: Enforra checks every refund before it happens.

The graph, the tool node and the tool are real. A script takes the place of the model, so this needs no API key.
"""

from pathlib import Path

from enforra import EnforraClient
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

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


def wants_refund(amount: float) -> AIMessage:
    """What a model answers when it wants to use the tool."""
    call = {"name": "refund_customer", "args": {"amount": amount}, "id": f"call_{amount}"}
    return AIMessage(content="", tool_calls=[call])


# In your agent, this is a real model that knows the tool.
model = GenericFakeChatModel(messages=iter([wants_refund(20), wants_refund(5000), AIMessage("Done.")]))

graph = StateGraph(MessagesState)
graph.add_node("model", lambda state: {"messages": model.invoke(state["messages"])})
graph.add_node("tools", ToolNode([refund_customer]))
graph.add_edge(START, "model")
graph.add_conditional_edges("model", tools_condition)
graph.add_edge("tools", "model")

state = graph.compile().invoke({"messages": "Please refund my order."})

for message in state["messages"]:
    for call in getattr(message, "tool_calls", []):
        print(f"\nThe agent calls {call['name']} with {call['args']}")
    if isinstance(message, ToolMessage):
        print(f"  {message.content}")
