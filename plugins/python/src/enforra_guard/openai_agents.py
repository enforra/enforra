"""OpenAI Agents SDK: checks every function tool and every MCP tool of an agent.

    from enforra_guard.openai_agents import protect

    agent = protect(Agent(name="Support", tools=[issue_refund]), "support-agent")

It also covers the agents this one hands work to, as a handoff or as a tool. Call it last, when the agents have all
their tools. Needs openai-agents 0.10 or newer.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Iterable, Iterator, Mapping
from contextvars import ContextVar
from typing import Any, TypeGuard

from agents import Agent, AgentHooks, FunctionTool, ToolGuardrailFunctionOutput, ToolInputGuardrail, ToolInputGuardrailData
from agents.agent import AgentBase

from .guard import Blocked, Guard, ScriptChanged, refuse_unchecked
from .request import Conversation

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
        member.tools = [_guarded(tool, guard) if _is_checkable(tool) else tool for tool in member.tools]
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


class _Run:
    """What the models of one run have got last. An agent and the agents that are its tools share the usage of the run."""

    def __init__(self) -> None:
        self.above: list[Any] = []  # the agent that speaks with the user
        self.below: dict[int, list[Any]] = {}  # each agent that works as a tool right now, by its id
        self.open_agent_tools = 0


def _run_of(context: Any) -> _Run:
    return vars(context.usage).setdefault("enforra_run", _Run())


# The call of an MCP tool that comes next. A server does not learn for which agent it works.
_mcp_call: ContextVar[Any] = ContextVar("enforra_mcp_call", default=None)


def _listen(member: Agent[Any]) -> None:
    """Right before each question to the model, the SDK shows its hooks what the model gets. Your own hooks stay as they are, and
    several agents can share them."""
    hooks = member.hooks = member.hooks or AgentHooks()
    if hasattr(hooks.on_llm_start, "enforra"):
        return
    asked, started, ended = hooks.on_llm_start, hooks.on_tool_start, hooks.on_tool_end

    async def on_llm_start(context: Any, agent: Any, system_prompt: Any, input_items: Any) -> None:
        run = _run_of(context)
        if run.open_agent_tools == 0:
            run.above, run.below = list(input_items), {}
        else:
            run.below[id(agent)] = [*run.below.get(id(agent), ()), *input_items]  # it can be called twice at once
        await asked(context, agent, system_prompt, input_items)

    async def on_tool_start(context: Any, agent: Any, tool: Any) -> None:
        _run_of(context).open_agent_tools += _is_agent(tool)
        await started(context, agent, tool)

    async def on_tool_end(context: Any, agent: Any, tool: Any, result: Any) -> None:
        run = _run_of(context)
        run.open_agent_tools = max(0, run.open_agent_tools - _is_agent(tool))
        await ended(context, agent, tool, result)

    on_llm_start.enforra = True  # type: ignore[attr-defined]
    hooks.on_llm_start, hooks.on_tool_start, hooks.on_tool_end = on_llm_start, on_tool_start, on_tool_end  # type: ignore[method-assign]


def _conversation(context: Any, agent: Any) -> Conversation | None:
    """What the user wrote, and what the tools have answered.

    An agent that is a tool of another one hears only that one, and its words can come out of an email. So they count as
    something that was read, after everything that the other agent has read itself.
    """
    run = vars(context.usage).get("enforra_run") if getattr(context, "usage", None) else None
    if run is None:
        return None
    above = _read(run.above)
    if id(agent) not in run.below:
        return above
    own = _read(run.below[id(agent)])
    told = [("the agent that called this one", text) for text in own.asked]
    return Conversation(above.asked, [*above.answers, *told, *own.answers])


def _read(items: Iterable[Any]) -> Conversation:
    entries = [item if isinstance(item, Mapping) else getattr(item, "__dict__", {}) for item in items]
    names = {entry.get("call_id"): entry.get("name") for entry in entries if entry.get("type") == "function_call"}
    return Conversation(
        [_text(entry.get("content")) for entry in entries if entry.get("role") == "user"],
        [
            (str(names.get(entry.get("call_id")) or entry.get("name") or ""), _text(entry["output"]))
            for entry in entries
            if entry.get("output")
        ],
    )


def _text(content: Any) -> str:
    """A text, or a list of parts. Pictures and files are left out."""
    if isinstance(content, str):
        return content
    if not isinstance(content, Iterable):
        return ""
    parts = (part.get("text") if isinstance(part, Mapping) else getattr(part, "text", None) for part in content)
    return "\n".join(part for part in parts if isinstance(part, str))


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
            permit = await guard._aask(original.name, _parse(arguments), {"sub_agent": data.agent.name}, _conversation(data.context, data.agent))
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

        def execute(args: dict[str, Any]) -> Any:
            return original.on_invoke_tool(context, arguments if unchanged else json.dumps(args))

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
        conversation = _conversation(call, getattr(call, "agent", None)) if call else None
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
