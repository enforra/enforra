"""CrewAI: checks every tool call of every crew and agent in this process.

    from enforra_guard.crewai import protect

    protect("support-crew")  # once, before kickoff()

If you have hooks of your own that change arguments, register them first: Enforra has to see what the tool gets.
Needs crewai 1.15.5 or newer.
"""

from __future__ import annotations

import functools
import inspect
import json
import weakref
from collections.abc import Callable
from contextvars import ContextVar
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
from .request import Conversation

__all__ = ["protect"]

_guard: Guard | None = None
# The calls that are running now: the permit, or why there is none. CrewAI gives both hooks the same dict of arguments,
# which is how the second hook finds what the first one learned. The dict is kept so that its id stays taken.
_open: dict[int, tuple[dict[str, Any], Permit | str]] = {}
# One entry for each run of the tool since a person said yes to this call. None when nobody was asked.
_runs: ContextVar[list[bool] | None] = ContextVar("enforra_runs", default=None)
# For the second look: what the tools have answered in the last run of each task, and when that run began.
_read: dict[int, tuple[Any, list[tuple[str, str]]]] = {}
# An input of kickoff() that is longer is a text, such as an email, unless its name says that it is the wish of the user.
_LONGEST_WISH = 200
_WISHES = frozenset(
    "ask goal instruction instructions message objective prompt query question request requirement requirements task topic".split()
)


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
        context = {"crew_agent": str(getattr(call.agent, "role", ""))[:128]}
        outcome = _guard.ask(call.tool_name, args, context, _conversation(call) if _guard.second_look else None)
        if outcome.args != args:
            args.clear()  # CrewAI keeps this very dict and hands it to the tool
            args.update(outcome.args)
    except Blocked as blocked:
        outcome = str(blocked)
    except Exception as error:
        outcome = f"Blocked by Enforra: the check itself failed ({type(error).__name__})."
    _open[id(args)] = (args, outcome)
    is_approved = isinstance(outcome, Permit) and outcome.binding is not None
    _runs.set([] if is_approved else None)
    if is_approved and call.tool:
        _run_once(call.tool)
    return False if isinstance(outcome, str) else None


def _after(call: Any) -> str | None:
    """Reports an approved call, or tells the agent why its call was blocked."""
    _, outcome = _open.pop(id(call.tool_input), (None, None))
    _runs.set(None)
    if isinstance(outcome, Permit) and _guard:
        _guard.report(outcome, _failure(call.raw_tool_result))
        if _guard.second_look and call.task is not None:
            raw = call.raw_tool_result
            _texts_of(call.task).append((call.tool_name, json.dumps(raw, default=str) if isinstance(raw, (dict, list)) else str(raw)))
    return outcome if isinstance(outcome, str) else None


def _texts_of(task: Any) -> list[tuple[str, str]]:
    """What the tools have answered in this run of the task. It is forgotten with the task."""
    began = getattr(task, "start_time", None)
    known = _read.get(id(task))
    if known is None:
        weakref.finalize(task, _read.pop, id(task), None)
    if known is None or known[0] != began:
        known = _read[id(task)] = (began, [])
    return known[1]


def _conversation(call: Any) -> Conversation | None:
    """What the user wrote, and what the agent has read. None for an agent that works without a task, as with Agent.kickoff()."""
    if call.task is None:
        return None
    tasks = list(getattr(call.crew, "tasks", None) or [call.task])
    asked = [call.task.description]
    read = [
        (f"the task of {getattr(task.agent, 'role', 'another agent')}", str(task.output.raw))
        for task in tasks
        if task is not call.task and getattr(task, "output", None)
    ]
    if all(task is not call.task for task in tasks):  # another agent has given it this work, and may have been misled
        read.append(("another agent", call.task.description))
        asked = [task.description for task in tasks]
    inputs = []
    for name, text in (getattr(call.crew, "_inputs", None) or {}).items():
        is_text = isinstance(text, str) and (len(text) > _LONGEST_WISH or "\n" in text.strip())
        if is_text and name.lower().rpartition("_")[2] not in _WISHES and any(text in wish for wish in asked):
            inputs.append((f"the input {name}", text))
            asked = [wish.replace(text, f"{{{name}}}") for wish in asked]
    return Conversation(asked, [*inputs, *read, *_texts_of(call.task)])


def _run_once(tool: Any) -> None:
    """When a model writes its calls as text, CrewAI runs a tool that raised up to six times. A yes is for one run."""
    func = getattr(tool, "func", None)
    if not callable(func) or hasattr(func, "enforra_once"):
        return

    def count() -> None:
        runs = _runs.get()
        if runs is None:
            return
        if runs:
            raise Blocked("the tool failed, and the approval was for one run. Make the call again to ask for a new one.")
        runs.append(True)

    tool.func = _counted(func, count)
    tool.func.enforra_once = True


def _counted(func: Callable[..., Any], count: Callable[[], None]) -> Any:
    if inspect.iscoroutinefunction(func):

        @functools.wraps(func)
        async def later(*args: Any, **options: Any) -> Any:
            count()
            return await func(*args, **options)

        return later

    @functools.wraps(func)
    def now(*args: Any, **options: Any) -> Any:
        count()
        return func(*args, **options)

    return now


def _failure(result: Any) -> str | None:
    """CrewAI hands the errors of a tool to its hooks as text, or as a ToolFailure."""
    text = result.lstrip() if isinstance(result, str) else ""
    # Then CrewAI has answered itself, because of a usage limit or for the same call twice in a row.
    if "usage limit" in text[:300] and "cannot be used anymore" in text[:300]:
        return "NotRun"
    if text.startswith("I tried reusing the same input"):
        return "NotRun"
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
