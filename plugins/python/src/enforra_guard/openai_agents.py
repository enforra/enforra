"""OpenAI Agents SDK: checks every function tool and every MCP tool of an agent.

    from enforra_guard.openai_agents import protect

    agent = protect(Agent(name="Support", tools=[issue_refund]), "support-agent")

It also covers the agents this one hands work to, as a handoff or as a tool. Call it last, when the agents have all
their tools. Needs openai-agents 0.10 or newer.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, TypeGuard

from agents import Agent, AgentHooks, FunctionTool, ToolGuardrailFunctionOutput, ToolInputGuardrail, ToolInputGuardrailData
from agents.agent import AgentBase

from .guard import Blocked, Guard, ScriptChanged, refuse_unchecked
from .request import NOT_SHOWN, UNHEARD, Conversation, passed_on, with_its_caller

__all__ = ["protect"]


def protect(agent: Agent[Any], agent_key: str | None = None, *, unchecked: Iterable[str] = (), **settings: Any) -> Any:
    """Changes the agent itself and returns it.

    Takes the settings of Guard, such as `second_look`, a function that asks a small AI model of yours, and `unchecked`: names of tools you want to use although nobody can check them, such
    as the web search that OpenAI runs on its own servers.
    """
    guard = Guard(agent_key, **settings)
    team = list(_team(agent))
    refuse_unchecked((name for member in team for name in _not_checkable(member)), unchecked)
    for member in team:
        member.tools = [
            _guarded(tool, guard) if _is_checkable(tool) else _passing_on(tool) if _is_agent(tool) else tool
            for tool in member.tools
        ]
        for server in member.mcp_servers:
            _guard_server(server, guard)
        if guard.second_look and isinstance(member, Agent):
            _listen(member)
    return agent


def _team(agent: AgentBase[Any]) -> Iterator[AgentBase[Any]]:
    """The agent and every agent it can hand work to, as a handoff or as a tool."""
    seen: set[int] = set()
    todo = [agent]
    while todo:
        member = todo.pop()
        if id(member) in seen:
            continue
        seen.add(id(member))
        yield member
        partners = [_agent_behind(handoff) for handoff in getattr(member, "handoffs", ())]
        partners += [_agent_behind(tool) for tool in member.tools if _is_agent(tool)]
        todo += [partner for partner in partners if partner]


def _agent_behind(partner: Any) -> AgentBase[Any] | None:
    if isinstance(partner, AgentBase):
        return partner
    reference = getattr(partner, "_agent_ref", None)
    return reference() if reference else getattr(partner, "_agent_instance", None)


def _is_agent(tool: Any) -> bool:
    return bool(getattr(tool, "_is_agent_tool", False))


def _is_checkable(tool: Any) -> TypeGuard[FunctionTool]:
    """An agent used as a tool is not checked itself, its own tools are."""
    return isinstance(tool, FunctionTool) and not _is_agent(tool)


def _not_checkable(member: AgentBase[Any]) -> Iterator[str]:
    """Names of what runs without passing through a function tool or an MCP server of this agent."""
    if getattr(member, "capabilities", None):  # a SandboxAgent makes more tools for itself later
        yield member.name
    for tool in member.tools:
        if not _is_checkable(tool) and not (_is_agent(tool) and _agent_behind(tool)):
            yield tool.name
    for handoff in getattr(member, "handoffs", ()):
        if not _agent_behind(handoff):
            yield handoff.tool_name


# The conversation ----------------------------------------------------------------------------------------------------


class _Heard:
    """What an agent, and those that take over from it, have got so far. The SDK does not show everything each time: with
    `conversation_id` only what is new, and after a handoff, earlier texts can be missing."""

    def __init__(self) -> None:
        self.asked: dict[str, None] = {}  # each text once, at the place where it came last
        self.answers: dict[tuple[str, str], None] = {}
        self.is_over = False
        self._tools: dict[Any, str] = {}  # by the id of the call

    def hear(self, items: Iterable[Any]) -> None:
        for item in map(_fields, items):
            kind, call = str(item.get("type") or ""), item.get("call_id")
            result = item.get("output") or item.get("outputs") or item.get("results") or item.get("error")
            if item.get("role") == "user":
                _put_last(self.asked, _text(item.get("content")))
            elif kind == "function_call":
                self._tools[call] = str(item.get("name"))
            elif result or kind in _SEEN_BY_THE_MODEL_ONLY:
                tool = self._tools.get(call) or item.get("name") or kind.removesuffix("_output").removesuffix("_call")
                if text := _text_of_result(result):
                    _put_last(self.answers, (str(tool), text))


def _put_last(seen: dict[Any, None], one: Any) -> None:
    seen.pop(one, None)
    seen[one] = None


# What these have found stands in none of the items, or only when you ask OpenAI for it.
_SEEN_BY_THE_MODEL_ONLY = frozenset(("web_search_call", "file_search_call", "code_interpreter_call", "compaction"))

# The call of a tool that is running here. An agent that it starts has a conversation of its own, also when both count into the
# same `usage`.
_running_call: ContextVar[str] = ContextVar("enforra_running_call", default="")
# The call of an MCP tool that comes next. A server does not learn for which agent it works.
_mcp_call: ContextVar[Any] = ContextVar("enforra_mcp_call", default=None)


def _conversations(context: Any) -> dict[str, _Heard]:
    """Those of this run and of the agents that are tools in it. They share the usage of the run."""
    return vars(context.usage).setdefault("enforra_heard", {})


def _listen(member: Agent[Any]) -> None:
    """The SDK shows its hooks what a model gets and what it answers. Your own hooks stay as they are, and several agents can
    share them."""
    hooks = member.hooks = member.hooks or AgentHooks()
    if hasattr(hooks.on_start, "enforra"):
        return
    started, ended, asked, answered = hooks.on_start, hooks.on_end, hooks.on_llm_start, hooks.on_llm_end

    def heard_in(context: Any) -> _Heard:
        return _conversations(context).setdefault(_running_call.get(), _Heard())

    async def on_start(context: Any, agent: Any) -> None:
        if heard_in(context).is_over:  # a new run, and not a handoff
            del _conversations(context)[_running_call.get()]
        await started(context, agent)

    async def on_end(context: Any, agent: Any, output: Any) -> None:
        heard_in(context).is_over = True
        await ended(context, agent, output)

    async def on_llm_start(context: Any, agent: Any, system_prompt: Any, input_items: Any) -> None:
        heard_in(context).hear(input_items)
        await asked(context, agent, system_prompt, input_items)

    async def on_llm_end(context: Any, agent: Any, response: Any) -> None:
        heard_in(context).hear(response.output)  # with what tools have returned that OpenAI runs itself
        await answered(context, agent, response)

    on_start.enforra = True  # type: ignore[attr-defined]
    hooks.on_start, hooks.on_end = on_start, on_end  # type: ignore[method-assign]
    hooks.on_llm_start, hooks.on_llm_end = on_llm_start, on_llm_end  # type: ignore[method-assign]


def _conversation(context: Any) -> Conversation:
    """What the user wrote, and what the agent has read."""
    usage = getattr(context, "usage", None)
    heard = _conversations(context).get(_running_call.get()) if usage else None
    return Conversation(list(heard.asked), list(heard.answers)) if heard else UNHEARD


@contextmanager
def _running(context: Any) -> Iterator[None]:
    call = getattr(context, "tool_call_id", None) or _running_call.get()
    before = _running_call.set(call)
    try:
        yield
    finally:
        _running_call.reset(before)
        conversations = vars(context.usage).get("enforra_heard", {}) if getattr(context, "usage", None) else {}
        if call and call in conversations and conversations[call].is_over:  # and not waiting for a yes, to go on later
            del conversations[call]


def _fields(item: Any) -> Mapping[str, Any]:
    return item if isinstance(item, Mapping) else getattr(item, "__dict__", {})


def _text_of_result(result: Any) -> str:
    """Several records in one answer stay records, as MCP writes them."""
    texts = [_fields(part).get("text") for part in result] if isinstance(result, (list, tuple)) else []
    if len(texts) > 1 and all(isinstance(text, str) for text in texts) and any(re.match(r"\s*[{\[]", text) for text in texts):
        return json.dumps([{"type": "text", "text": text} for text in texts], ensure_ascii=False)
    return _text(result, NOT_SHOWN)


def _text(content: Any, instead: str = "") -> str:
    """A text, or a list of parts. `instead` stands for a part without one, such as a picture."""
    if isinstance(content, str):
        return content
    if isinstance(content, (list, tuple)):
        return "\n".join(filter(None, (_text(part, instead) for part in content)))
    texts = [text for name in ("text", "logs", "stdout", "stderr") if isinstance(text := _fields(content).get(name), str)]
    return "\n".join(filter(None, texts)) if texts else instead


# Function tools ------------------------------------------------------------------------------------------------------


def _guarded(tool: FunctionTool, guard: Guard) -> FunctionTool:
    """A copy of the tool with one more guardrail, which asks Enforra, and an invoke that needs its permit."""
    original: FunctionTool = getattr(tool.on_invoke_tool, "enforra_original", tool)
    guard.register(
        [
            {
                "name": original.name,
                "description": original.description,
                "input_schema": original.params_json_schema,
                "system": "openai",
            }
        ]
    )

    async def enforra(data: ToolInputGuardrailData) -> ToolGuardrailFunctionOutput:
        arguments = data.context.tool_arguments
        try:
            permit = await guard._aask(
                original.name, _parse(arguments), {"sub_agent": data.agent.name}, _conversation(data.context)
            )
        except Blocked as blocked:
            return ToolGuardrailFunctionOutput.reject_content(str(blocked))
        data.context.enforra_permit = (arguments, permit)  # type: ignore[attr-defined]
        return ToolGuardrailFunctionOutput.allow()

    async def invoke(context: Any, arguments: str) -> Any:
        asked, permit = vars(context).pop("enforra_permit", (None, None))
        if permit is None or asked != arguments:  # somebody calls the tool without its guardrails
            try:
                permit = await guard.aask(original.name, _parse(arguments))
            except Blocked as blocked:
                return str(blocked)
        unchanged = permit.args == _parse(arguments)

        async def execute(args: dict[str, Any]) -> Any:
            with _running(context):
                return await original.on_invoke_tool(context, arguments if unchanged else json.dumps(args))

        try:
            return await guard.ause(permit, execute, _failure)
        except ScriptChanged as changed:
            return str(changed)

    invoke.enforra_original = original  # type: ignore[attr-defined]
    guarded = copy.copy(original)
    guarded.on_invoke_tool = invoke
    if callable(original.needs_approval):
        guarded.needs_approval = _asks_as_before(original)
    guarded.tool_input_guardrails = [*(original.tool_input_guardrails or []), ToolInputGuardrail(enforra)]
    return guarded


def _passing_on(tool: FunctionTool) -> FunctionTool:
    """A copy of an agent that is a tool. It is not checked itself, its own tools are. What the agent that calls it has heard
    goes along."""
    original: FunctionTool = getattr(tool.on_invoke_tool, "enforra_original", tool)

    async def invoke(context: Any, arguments: str) -> Any:
        heard = with_its_caller(_conversation(context))
        with _running(context), passed_on(heard):
            return await original.on_invoke_tool(context, arguments)

    invoke.enforra_original = original  # type: ignore[attr-defined]
    passing_on = copy.copy(original)
    passing_on.on_invoke_tool = invoke
    return passing_on


def _asks_as_before(original: FunctionTool) -> Any:
    """Your own `needs_approval` of the SDK. Newer versions also ask when an argument was left out or changed, and see
    that only at the invoke of the original tool."""
    try:
        from agents.util._approvals import evaluate_function_tool_approval as evaluate
    except ImportError:
        return original.needs_approval

    async def needs_approval(context: Any, args: dict[str, Any], call_id: str) -> bool:
        return (await evaluate(original, context, json.dumps(args), call_id)).outcome == "require_approval"

    return needs_approval


def _parse(arguments: str) -> dict[str, Any]:
    try:
        args = json.loads(arguments or "{}")
    except ValueError:
        args = None
    if not isinstance(args, dict):
        raise Blocked("the arguments are not a JSON object, so they could not be checked.")
    return args


def _failure(result: Any) -> str | None:
    """The SDK turns an error of a tool into this text."""
    failed = isinstance(result, str) and result.startswith("An error occurred while running the tool")
    return "ToolError" if failed else None


# MCP tools -----------------------------------------------------------------------------------------------------------


def _guard_server(server: Any, guard: Guard) -> None:
    """Every call of an MCP tool goes through call_tool() of its server."""
    earlier = getattr(server.call_tool, "enforra_agent_key", guard.agent_key)
    if earlier != guard.agent_key:
        raise ValueError(f"The MCP server {server.name} already belongs to {earlier}. Give each agent its own object.")
    call_tool = getattr(server.call_tool, "enforra_original", server.call_tool)
    list_tools = getattr(server.list_tools, "enforra_original", server.list_tools)
    name = guard.name_of_server(server.name)

    async def guarded_call_tool(tool_name: str, arguments: dict[str, Any] | None, *more: Any, **options: Any) -> Any:
        async def execute(effective: dict[str, Any]) -> Any:
            return await call_tool(tool_name, None if arguments is None else effective, *more, **options)

        context = {"mcp_server_key": name, "mcp_server_name": name, "mcp_tool": tool_name[:256]}
        call = _mcp_call.get()
        _mcp_call.set(None)
        conversation = _conversation(call) if call else UNHEARD
        try:
            return await guard.arun(
                tool_name, arguments or {}, execute, context=context, failure=_mcp_failure, conversation=conversation
            )
        except Blocked as blocked:
            return _mcp_error(str(blocked))

    async def learning_list_tools(*args: Any, **options: Any) -> Any:
        tools = await list_tools(*args, **options)
        described = [
            {
                "name": tool.name,
                "description": tool.description,
                "input_schema": getattr(tool, "inputSchema", None) or getattr(tool, "input_schema", None),
                "system": name,
            }
            for tool in tools
        ]
        guard.register(described, watch=True)
        return tools

    resolver = getattr(server, "tool_meta_resolver", None)
    resolver = getattr(resolver, "enforra_original", resolver)

    def resolve(call: Any) -> Any:
        """The SDK asks this right before call_tool(), and tells it for which run. Your own resolver goes on as before."""
        _mcp_call.set(call.run_context)
        return resolver(call) if resolver else None

    if guard.second_look:
        resolve.enforra_original = resolver  # type: ignore[attr-defined]
        server.tool_meta_resolver = resolve
    guarded_call_tool.enforra_original = call_tool  # type: ignore[attr-defined]
    guarded_call_tool.enforra_agent_key = guard.agent_key  # type: ignore[attr-defined]
    learning_list_tools.enforra_original = list_tools  # type: ignore[attr-defined]
    server.call_tool, server.list_tools = guarded_call_tool, learning_list_tools


def _mcp_error(text: str) -> Any:
    """What an MCP server answers when a tool did not work. The model gets the text and can go on."""
    from mcp.types import CallToolResult

    return CallToolResult.model_validate({"content": [{"type": "text", "text": text}], "isError": True})


def _mcp_failure(result: Any) -> str | None:
    return "ToolError" if getattr(result, "isError", None) or getattr(result, "is_error", None) else None
