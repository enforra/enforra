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
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import BaseTool
from langchain_core.utils.function_calling import convert_to_openai_tool
from langgraph.errors import GraphBubbleUp

from .guard import Blocked, Guard, refuse_unchecked
from .request import MAYBE_USED, NOT_SHOWN, Conversation
from .second_look import SecondLook

__all__ = ["EnforraMiddleware"]


class EnforraMiddleware(AgentMiddleware):
    """Takes the settings of Guard, and `unchecked`: names of tools the model provider runs, which nobody can check.

    `second_look` can also be a chat model of LangChain: second_look=init_chat_model("gpt-5-mini").
    """

    def __init__(
        self, agent_key: str | None = None, *, unchecked: Iterable[str] = (), second_look: Any = None, **settings: Any
    ) -> None:
        super().__init__()
        ask = _asking(second_look) if hasattr(second_look, "invoke") else second_look
        self.guard = Guard(agent_key, second_look=ask, **settings)
        self.unchecked = frozenset(unchecked)
        self._of_the_provider: dict[str, None] = {}  # the tools of this agent that nobody can check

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
            result = self.guard.run(
                call["name"], call["args"], execute, conversation=self._conversation(request), failure=_failure
            )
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
            result = await self.guard.arun(
                call["name"], call["args"], execute, conversation=self._conversation(request), failure=_failure
            )
        except Blocked as blocked:
            return _refusal(call, blocked)
        if isinstance(result, GraphBubbleUp):
            raise result
        return result

    def _learn(self, tools: Iterable[Any]) -> None:
        of_the_provider = [_provider_tool(tool) for tool in tools if isinstance(tool, dict)]
        refuse_unchecked(of_the_provider, self.unchecked)
        self._of_the_provider.update(dict.fromkeys(of_the_provider))
        self.guard.register(
            _describe(tool)
            for tool in tools
            if isinstance(tool, BaseTool) and not self.guard.is_registered(tool.name)
        )

    def _conversation(self, request: Any) -> Conversation:
        """What the user wrote and what the tools have answered, out of the messages of the agent."""
        state = request.state
        messages = (state.get("messages") if isinstance(state, dict) else getattr(state, "messages", None)) or []
        # In a graph of several agents, each of them often hands on its result in the name of a human, with a name of its own.
        # When everybody has one, it is a chat of several people.
        has_other_agents = any(
            isinstance(message, HumanMessage) and not message.name and not _added_by(message) for message in messages
        )
        asked: list[str] = []
        answers: list[tuple[str, str]] = []
        for message in messages:
            if isinstance(message, ToolMessage):
                answers.append((message.name or "", message.text or (NOT_SHOWN if message.content else "")))
            elif isinstance(message, HumanMessage):
                other = _added_by(message) or (message.name if has_other_agents else None)
                if other:
                    answers.append((other, message.text))
                else:
                    asked.append(message.text)
        # What a tool of the model provider has found, such as its web search, is in none of the messages.
        return Conversation(asked, [*answers, *((name, MAYBE_USED) for name in self._of_the_provider)])


def _added_by(message: HumanMessage) -> str | None:
    """LangChain marks what stands there in the name of the user and was not typed by the user: its summary of a long conversation,
    which a model has made out of everything it had read, or what a task in the background has found."""
    source = message.additional_kwargs.get("lc_source")
    if source == "summarization":
        return "the summary of the conversation"
    return f"a message of {source}" if source and isinstance(source, str) else None


def _asking(model: Any) -> SecondLook:
    """Its answer is no part of the run, so nobody who streams the agent sees it."""
    config = {"callbacks": [], "tags": ["nostream", "langsmith:nostream"]}
    return lambda question: str(
        model.invoke([("system", question.system), ("human", question.prompt)], config=config).text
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
