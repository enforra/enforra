"""CrewAI: checks every tool call of every crew and agent in this process.

    from enforra_guard.crewai import protect

    protect("support-crew")  # once, before kickoff()

If you have hooks of your own that change arguments or results, register them first: Enforra has to see what the tool and the
agent get.
Needs crewai 1.15.5 or newer.
"""

from __future__ import annotations

import contextlib
import functools
import inspect
import json
import re
import weakref
from collections.abc import Callable, Iterator, Mapping
from contextvars import ContextVar
from typing import Any, NamedTuple

from crewai import Task
from crewai.events import AgentExecutionStartedEvent, LiteAgentExecutionStartedEvent, crewai_event_bus
from crewai.hooks import (
    get_before_tool_call_hooks,
    register_after_tool_call_hook,
    register_before_tool_call_hook,
)
from crewai.utilities.i18n import I18N_DEFAULT
from crewai.utilities.pydantic_schema_utils import generate_model_description
from crewai.utilities.string_utils import interpolate_only, sanitize_tool_name

from .guard import Blocked, Guard, Permit
from .request import NOT_SHOWN, UNHEARD, Conversation, pass_on, the_caller, told_by

__all__ = ["protect"]

_guard: Guard | None = None


class _Call(NamedTuple):
    tool: str
    args: dict[str, Any]
    outcome: Permit | str  # the permit, or why there is none
    is_ready: Callable[[], None]  # the agents that start from now on are not started by this call
    of_crewai: weakref.ref[Any]  # its own object for this call, which is gone as soon as the call is over
    around: _Call | None


# The call that is running here. CrewAI runs both hooks and the tool between them in one context.
_running: ContextVar[_Call | None] = ContextVar("enforra_running", default=None)
# One entry for each run of the tool since a person said yes to this call. None when nobody was asked.
_runs: ContextVar[list[bool] | None] = ContextVar("enforra_runs", default=None)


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
    around = _running.get()
    while around and around.of_crewai() is None:  # another hook, for example, has ended that call before its second one of ours
        around.is_ready()
        around = around.around
    outcome: Permit | str
    try:
        assert _guard
        _learn([call.tool] if call.tool else [])
        context = {"crew_agent": str(getattr(call.agent, "role", ""))[:128]}
        outcome = _guard.ask(call.tool_name, args, context, _conversation(call) if _guard.second_look else UNHEARD)
        if outcome.args != args:
            args.clear()  # CrewAI keeps this very dict and hands it to the tool
            args.update(outcome.args)
    except Blocked as blocked:
        outcome = str(blocked)
    except Exception as error:
        outcome = f"Blocked by Enforra: the check itself failed ({type(error).__name__})."
    is_ready = pass_on(outcome.conversation if isinstance(outcome, Permit) else None)
    _running.set(_Call(call.tool_name, args, outcome, is_ready, weakref.ref(call), around))
    is_approved = isinstance(outcome, Permit) and outcome.binding is not None
    _runs.set([] if is_approved else None)
    if is_approved and call.tool:
        _run_once(call.tool)
    return False if isinstance(outcome, str) else None


def _after(call: Any) -> str | None:
    """Reports an approved call, or tells the agent why its call was blocked."""
    running = _running.get()
    # Without arguments, CrewAI makes a new dict for each hook.
    if running is None or running.tool != call.tool_name or (call.tool_input and running.args is not call.tool_input):
        return None  # a hook of your own has stopped the call before we saw it
    _running.set(running.around)
    running.is_ready()
    _runs.set(None)
    if isinstance(running.outcome, str):
        return running.outcome
    if _guard:
        _guard.report(running.outcome, _failure(call.raw_tool_result))
        if _guard.second_look and call.task is not None:
            _texts_of(call).append((call.tool_name, _told(call)))
    return None


# What the agent has heard, for the second look ------------------------------------------------------------------------

# What the tools have answered in the last run of each task, and something that is another one in each run.
_read: dict[int, tuple[Any, list[tuple[str, str]]]] = {}
# Inputs of kickoff() with one of these names are the wish of the user, and all others are something that the crew has read.
_IS_A_WISH = re.compile(
    r"(user_)?(ask|goal|instructions?|objective|prompt|query|question|request|requirements?|task|topic)|user_(input|message)",
    re.IGNORECASE,
)
_LONGEST_VALUE = 120  # a longer input is a text, and no name, number or date
_PLACEHOLDER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_-]*)\}")


def _conversation(call: Any) -> Conversation:
    """What the user wrote, and what the agent has read. Unheard for an agent without a task, as with Agent.kickoff()."""
    task, crew = call.task, call.crew
    if task is None:
        return UNHEARD
    tasks = [*(getattr(crew, "tasks", None) or [task])]
    inputs = getattr(crew, "_inputs", None) or {}
    wishes = {name: str(value) for name, value in inputs.items() if _IS_A_WISH.fullmatch(name)}
    template, filled = _description_of(task, crew, inputs)
    asked = [_PLACEHOLDER.sub(lambda name: wishes.get(name[1], name[0]), template), *_said_in_the_chat(inputs)]
    read = [*_records_and_texts({name: value for name, value in inputs.items() if name not in wishes})]
    plan = ""
    if filled and getattr(crew, "planning", False) and "crew_chat_messages" not in inputs:
        plan = task.description.partition(filled)[2].strip()
    if plan:  # it sounds like an order out of a text. But a model of yours has made it, and its thoughts are no evidence
        read.append(("the plan of the crew", "(made by a model of this crew, out of its tasks and their inputs)"))
    about = [*_about_the_agent(call.agent)]
    times = 2 if about else 1  # then everything is one prompt, and older versions write the task into it twice
    known = [*about, *[filled, plan, *_written_around(task, inputs)] * times, *_FIXED_WORDS * times]
    prompts = _prompts_of(call.agent)
    asked += [said[1] for said in map(_FEEDBACK.fullmatch, prompts) if said]
    # The first one is the task, or what a model has made of everything when it became too long. The others are CrewAI's own.
    for prompt in prompts[:1]:
        for text in known:
            if text and text in prompt:
                prompt = prompt.replace(text, "\n", 1)
        for one in tasks:
            output = str(getattr(getattr(one, "output", None), "raw", None) or "")
            if one is not task and len(output.split()) > 2 and output in prompt:
                read.append((f"the task of {str(getattr(one.agent, 'role', 'another agent'))[:128]}", output))
                prompt = prompt.replace(output, "\n", 1)
        if re.search(r"\w", prompt):  # results of tasks in other crews, memories and knowledge
            read.append(("the context of the task", prompt.strip()))
    if not prompts:
        read.append(("the context of the task", NOT_SHOWN))
    heard = Conversation([text for text in asked if text], [*read, *_texts_of(call)])
    is_given = all(one is not task for one in tasks)  # by another agent, which may have been misled
    return told_by(UNHEARD, heard) if is_given and the_caller() is None else heard


def _description_of(task: Any, crew: Any, inputs: Mapping[str, Any]) -> tuple[str, str]:
    """As you wrote it, and with the inputs in it. What CrewAI adds to it later, such as the plan of a model, is in none of them."""
    template = getattr(task, "_original_description", None) or getattr(task, "_input_description", None)
    if template is None:
        if getattr(crew, "planning", False):  # before 1.15.38, nobody can tell which part of it is the plan
            return "", ""
        template = task.description
    with contextlib.suppress(Exception):
        return template, interpolate_only(template, inputs) if inputs else template
    return template, template


def _said_in_the_chat(inputs: Mapping[str, Any]) -> list[str]:
    """By the user, before `crewai chat` has started the crew."""
    with contextlib.suppress(ValueError, TypeError, AttributeError):
        chat = json.loads(str(inputs.get("crew_chat_messages") or "[]"))
        return [str(message.get("content")) for message in chat if message.get("role") == "user"]
    return []


def _records_and_texts(inputs: Mapping[str, Any]) -> Iterator[tuple[str, str]]:
    """Names, numbers and dates are one record. An order can stand in everything else, and each of those stands for itself."""
    short = {}
    for name, value in inputs.items():
        if name == "crew_chat_messages":
            continue
        if isinstance(value, (dict, list)) or (isinstance(value, str) and (len(value) > _LONGEST_VALUE or "\n" in value.strip())):
            yield f"the input {name[:128]}", _as_json(value)
        else:
            short[name] = value
    if short:
        yield "the inputs of the crew", _as_json(short)


def _prompts_of(agent: Any) -> list[str]:
    """What CrewAI has told the agent in the name of the user: the task with everything around it, and later what a person said."""
    messages = getattr(getattr(agent, "agent_executor", None), "messages", None) or []
    texts = [message.get("content") or "" for message in messages if message.get("role") == "user"]
    return [
        text if isinstance(text, str) else "\n".join(str(part.get("text") or "") for part in text if isinstance(part, dict))
        for text in texts
    ]


def _fixed_words() -> list[str]:
    """What CrewAI itself writes around each task, without the places that it fills in."""
    sections = getattr(I18N_DEFAULT, "_prompts", {}).values()
    texts = ["Trigger Payload:", *(text for section in sections for text in section.values() if isinstance(text, str))]
    words = {part.strip() for text in texts for part in re.split(r"\{\w+\}|\n", text)}
    return sorted((part for part in words if len(part) >= 8), key=len, reverse=True)


_FIXED_WORDS = _fixed_words()
# A person has read the result and wants something changed.
_FEEDBACK = re.compile(
    re.escape(I18N_DEFAULT.slice("feedback_instructions").strip()).replace(re.escape("{feedback}"), "(.*)"), re.DOTALL
)


@functools.lru_cache(maxsize=1)
def _about_markdown() -> str:
    """What CrewAI adds for Task(markdown=True). It stands nowhere else."""
    plain, more = (Task(description="-", expected_output="-", markdown=markdown).prompt() for markdown in (False, True))
    return more.removeprefix(plain).strip()


def _written_around(task: Any, inputs: Mapping[str, Any]) -> list[str]:
    """What is no news in the prompt of this task. The rest has come from elsewhere. Each is only taken out word for word."""
    known = [I18N_DEFAULT.slice("expected_output").format(expected_output=task.expected_output)]
    if task.markdown:
        known.append(_about_markdown())
    for model in (task.output_json, task.output_pydantic):
        with contextlib.suppress(Exception):
            schema = generate_model_description(model, strip_null_types=False)["json_schema"]["schema"]
            known.append(json.dumps(schema, indent=2))
    return [*known, str(inputs.get("crewai_trigger_payload") or "")]


def _about_the_agent(agent: Any) -> Iterator[str]:
    """It usually stands in a prompt of its own. With `use_system_prompt=False` or a template of yours, it stands before the task."""
    executor = getattr(agent, "agent_executor", None)
    if any(message.get("role") == "system" for message in getattr(executor, "messages", None) or []):
        return
    about = {name: str(getattr(agent, name, None) or "") for name in ("role", "goal", "backstory")}
    yield I18N_DEFAULT.slice("role_playing").format(**about)
    yield from (str(getattr(executor, name, None) or "") for name in ("tools_description", "tools_names"))
    for template in ("system_template", "prompt_template", "response_template"):
        yield from (part.strip() for part in re.split(r"\{\{.*?\}\}", getattr(agent, template, None) or ""))


def _texts_of(call: Any) -> list[tuple[str, str]]:
    """What the tools have answered in this run of the task. It is forgotten with the task."""
    task = call.task
    messages = getattr(getattr(call.agent, "agent_executor", None), "messages", None)
    run = getattr(task, "start_time", None) or (messages[0] if messages else None)
    known = _read.get(id(task))
    if known is None:
        weakref.finalize(task, _read.pop, id(task), None)
    if known is None or known[0] is not run:
        known = _read[id(task)] = (run, [])
    return known[1]


def _told(call: Any) -> str:
    """What the tool has answered, as the agent gets it: a hook of your own may have taken something out of it."""
    raw, told = call.raw_tool_result, str(call.tool_result)
    if not told.startswith(str(raw)):
        return told
    return _as_json(raw) if isinstance(raw, (dict, list)) else str(raw)


def _as_json(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False, default=str)
    except (TypeError, ValueError, RecursionError):  # such as a dict with dates as names
        return str(value)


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
