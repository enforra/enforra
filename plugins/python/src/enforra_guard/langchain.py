"""LangChain: checks every tool call of an agent.

    from enforra_guard.langchain import EnforraMiddleware

    agent = create_agent(model, tools=tools, middleware=[EnforraMiddleware("support-agent")])

Put it last in the list. Then it sees a call exactly as the tool gets it, and also every repeat of a call.
Needs langchain 1.x.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable
from typing import Any

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage
from langchain_core.tools import BaseTool
from langchain_core.utils.function_calling import convert_to_openai_tool
from langgraph.errors import GraphBubbleUp

from .guard import Blocked, Guard, refuse_unchecked

__all__ = ["EnforraMiddleware"]


class EnforraMiddleware(AgentMiddleware):
    """Takes the settings of Guard, and `unchecked`: names of tools the model provider runs, which nobody can check."""

    def __init__(self, agent_key: str | None = None, *, unchecked: Iterable[str] = (), **settings: Any) -> None:
        super().__init__()
        self.guard = Guard(agent_key, **settings)
        self.unchecked = frozenset(unchecked)

    # Before the model is asked: learn which tools the agent has.

    def wrap_model_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        self._learn(request.tools)
        return handler(request)

    async def awrap_model_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        self._learn(request.tools)
        return await handler(request)

    # Around each tool call.

    def wrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        call = request.tool_call
        self._learn([request.tool])

        def execute(args: dict[str, Any]) -> Any:
            try:
                return handler(request.override(tool_call={**call, "args": args}))
            except GraphBubbleUp as pause:  # the tool pauses the whole graph, which is not an error
                return pause

        try:
            result = self.guard.run(call["name"], call["args"], execute, failure=_failure)
        except Blocked as blocked:
            return _refusal(call, blocked)
        if isinstance(result, GraphBubbleUp):
            raise result
        return result

    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        call = request.tool_call
        self._learn([request.tool])

        async def execute(args: dict[str, Any]) -> Any:
            try:
                return await handler(request.override(tool_call={**call, "args": args}))
            except GraphBubbleUp as pause:
                return pause

        try:
            result = await self.guard.arun(call["name"], call["args"], execute, failure=_failure)
        except Blocked as blocked:
            return _refusal(call, blocked)
        if isinstance(result, GraphBubbleUp):
            raise result
        return result

    def _learn(self, tools: Iterable[Any]) -> None:
        refuse_unchecked((_provider_tool(tool) for tool in tools if isinstance(tool, dict)), self.unchecked)
        self.guard.register(
            _describe(tool)
            for tool in tools
            if isinstance(tool, BaseTool) and not self.guard.is_registered(tool.name)
        )


def _refusal(call: dict[str, Any], blocked: Blocked) -> ToolMessage:
    """The model gets the reason and can go on without the tool."""
    return ToolMessage(str(blocked), name=call["name"], tool_call_id=call["id"], status="error")


def _failure(result: Any) -> str | None:
    return "ToolError" if getattr(result, "status", None) == "error" else None


def _describe(tool: BaseTool) -> dict[str, Any]:
    """With the parameters as the model sees them, so without those that LangChain fills in itself."""
    try:
        schema = convert_to_openai_tool(tool)["function"].get("parameters")
    except Exception:  # an unusual tool, its name and description have to do
        schema = None
    return {"name": tool.name, "description": tool.description, "input_schema": schema, "system": "langchain"}


def _provider_tool(tool: dict[str, Any]) -> str:
    """The one of Gemini is {"google_search": {}}: there, the name is the key."""
    name = tool.get("name") or tool.get("function", {}).get("name") or tool.get("type")
    return str(name or next(iter(tool), "a tool without a name"))
