"""CrewAI: checks every tool call of every crew and agent in this process.

    from enforra_guard.crewai import protect

    protect("support-crew")  # once, before kickoff()

If you have hooks of your own that change arguments, register them first: Enforra has to see what the tool gets.
Needs crewai 1.15.5 or newer.
"""

from __future__ import annotations

from typing import Any

from crewai.events import AgentExecutionStartedEvent, LiteAgentExecutionStartedEvent, crewai_event_bus
from crewai.hooks import (
    get_before_tool_call_hooks,
    register_after_tool_call_hook,
    register_before_tool_call_hook,
)
from crewai.utilities.pydantic_schema_utils import generate_model_description
from crewai.utilities.string_utils import sanitize_tool_name

from .guard import Blocked, Guard, Permit

__all__ = ["protect"]

_guard: Guard | None = None
# The calls that are running now: the permit, or why there is none. CrewAI gives both hooks the same dict of arguments,
# which is how the second hook finds what the first one learned. The dict is kept so that its id stays taken.
_open: dict[int, tuple[dict[str, Any], Permit | str]] = {}


def protect(agent_key: str | None = None, **settings: Any) -> Guard:
    """Takes the settings of Guard. Calling it again replaces them."""
    global _guard
    _guard = Guard(agent_key, **settings)
    if _before not in get_before_tool_call_hooks():
        register_before_tool_call_hook(_before)
        register_after_tool_call_hook(_after)
        crewai_event_bus.on(AgentExecutionStartedEvent)(_agent_started)
        crewai_event_bus.on(LiteAgentExecutionStartedEvent)(_agent_started)
    return _guard


def _agent_started(_source: Any, event: Any) -> None:
    _learn(event.tools or [])


def _before(call: Any) -> bool | None:
    """False stops the call. CrewAI runs the tool when a hook raises an error, so no error may leave this function."""
    args = call.tool_input
    outcome: Permit | str
    try:
        assert _guard
        _learn([call.tool] if call.tool else [])
        outcome = _guard.ask(call.tool_name, args, {"crew_agent": str(getattr(call.agent, "role", ""))[:128]})
        if outcome.args != args:
            args.clear()  # CrewAI keeps this very dict and hands it to the tool
            args.update(outcome.args)
    except Blocked as blocked:
        outcome = str(blocked)
    except Exception as error:
        outcome = f"Blocked by Enforra: the check itself failed ({type(error).__name__})."
    _open[id(args)] = (args, outcome)
    return False if isinstance(outcome, str) else None


def _after(call: Any) -> str | None:
    """Reports an approved call, or tells the agent why its call was blocked."""
    _, outcome = _open.pop(id(call.tool_input), (None, None))
    if isinstance(outcome, Permit) and _guard:
        _guard.report(outcome, _failure(call.raw_tool_result))
    return outcome if isinstance(outcome, str) else None


def _failure(result: Any) -> str | None:
    """CrewAI hands the errors of a tool to its hooks as text, or as a ToolFailure."""
    text = result.lstrip() if isinstance(result, str) else ""
    if text.startswith(("Error executing tool", "I encountered an error while trying to use the tool")):
        return "ToolError"
    return "ToolError" if type(result).__name__ == "ToolFailure" else None


def _learn(tools: Any) -> None:
    if _guard:
        new = [tool for tool in tools if not _guard.is_registered(sanitize_tool_name(tool.name))]
        _guard.register(_describe(tool) for tool in new)


def _describe(tool: Any) -> dict[str, Any]:
    """With the parameters as the model sees them."""
    try:
        schema = generate_model_description(tool.args_schema, strip_null_types=False)["json_schema"]["schema"]
    except Exception:  # an unusual tool, its name and description have to do
        schema = None
    return {
        "name": sanitize_tool_name(tool.name),
        "description": tool.description,
        "input_schema": schema,
        "system": "crewai",
    }
