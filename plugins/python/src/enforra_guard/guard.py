"""The steps around one tool call: decide, wait for a person, claim, run, report.

Nothing runs without a clear yes from Enforra. Everything else stops the call: a rule, no connection, an answer that
cannot be read, an approval that belongs to another action. Only the standard library is used.

Texts, such as the body of an email, are not sent. What counts as one is in texts.py.
"""

from __future__ import annotations

import asyncio
import hashlib
import http.client
import inspect
import json
import logging
import math
import os
import re
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass, fields, is_dataclass, replace
from enum import Enum
from types import SimpleNamespace
from typing import Any
from urllib.parse import quote

from .commands import facts_about_scripts
from .facts import facts_about
from .request import (
    UNHEARD,
    Conversation,
    cutter_for,
    facts_as_sent,
    passed_on,
    request_facts,
    the_caller,
    with_its_caller,
)
from .second_look import SecondLook, question_about, take_second_look
from .texts import Keeper, fingerprint, placeholders, same_name, to_json

VERSION = "0.5.0"
DEFAULT_API_BASE = "https://api.enforra.com"
REQUEST_TIMEOUT = 10  # seconds
MAX_BODY = 128 * 1024  # bytes, the most Enforra reads in one request

logger = logging.getLogger("enforra_guard")


class Blocked(Exception):
    """The tool call must not run. Its text is one line that a developer and a model can read."""

    def __init__(self, reason: str) -> None:
        super().__init__(" ".join(str(reason).split())[:500])

    @property
    def reason(self) -> str:
        return str(self.args[0])

    def __str__(self) -> str:
        return f"Blocked by Enforra: {self.reason}"


class NoDecision(Blocked):
    """Enforra gave no usable answer, so the tool call must not run either."""


class ScriptChanged(Blocked):
    """Enforra decided about a script as it was then."""

    def __init__(self) -> None:
        super().__init__(
            "the script changed after it was checked, so the call did not run. Run it again to check the new one."
        )


class _Problem(Exception):
    """A request to Enforra that did not work, and why."""


@dataclass(frozen=True)
class Permit:
    """Leave to run a tool call once, with exactly these arguments."""

    args: dict[str, Any]
    # Only set when a person approved the call. Enforra then wants to hear how it went.
    event_id: str | None = None
    binding: str | None = None
    # The tool, when the scripts that it starts must still be the same as soon as it runs, and what was found in them.
    tool: str | None = None
    script: dict[str, Any] | None = None
    # What was heard before this call, for the agents that the tool starts. None when nobody has said it.
    conversation: Conversation | None = None


class Guard:
    """Asks Enforra about the tool calls of one agent.

    What is not given here is read from the environment: ENFORRA_API_KEY, ENFORRA_AGENT_KEY,
    ENFORRA_AGENT_ENVIRONMENT, ENFORRA_API_BASE, ENFORRA_APPROVAL_WAIT_SECONDS and ENFORRA_SENT_LOG.

    agent_key         a fixed name for this agent, such as "support-agent"
    environment       such as "production". Without it, the "environment" in context counts, and otherwise "development"
    approval_timeout  how many seconds a call waits for a person, 600 unless you say otherwise
    context           facts about every call that your rules look at, such as {"team": "billing"}. Sent as they are
    command_folder    the folder on this computer in which your tools run commands, such as ".". With it, the scripts that
                      a command starts are read here, and Enforra learns whether they delete data, read secrets, use the
                      network or hide what they do
    hide              names of arguments whose value never leaves this process, besides the texts. In "customer.iban",
                      the last word is the name
    send              names of arguments that are sent as they are, although they are texts
    sent_log          a file on this computer that gets a line for each request, with everything that was sent
    second_look       a function that asks a small AI model of yours. With it, Enforra can have a second look before something
                      runs that none of your rules decides: did a text that the agent has read give the order, and not the
                      user? What the agent has read goes to your model only, and Enforra gets a number (second_look.py).
                      Values in `hide` are not shown to the model either
    """

    poll_seconds = 2.0

    def __init__(
        self,
        agent_key: str | None = None,
        *,
        environment: str | None = None,
        api_key: str | None = None,
        api_base: str | None = None,
        approval_timeout: float | None = None,
        context: Mapping[str, Any] | None = None,
        command_folder: str | os.PathLike[str] | None = None,
        hide: Iterable[str] = (),
        send: Iterable[str] = (),
        sent_log: str | os.PathLike[str] | None = None,
        second_look: SecondLook | None = None,
    ) -> None:
        self.agent_key = _setting(agent_key, "ENFORRA_AGENT_KEY")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", self.agent_key):
            raise ValueError(
                'Enforra needs a name for this agent, made of letters, digits, "-" and "_": '
                'pass agent_key="support-agent" or set ENFORRA_AGENT_KEY.'
            )
        self._api_key = _setting(api_key, "ENFORRA_API_KEY")
        if not re.fullmatch(r"[!-~]+", self._api_key):
            raise ValueError("ENFORRA_API_KEY is missing or not an API key. Create one in Enforra under API Keys.")
        self._set_environment = _setting(environment, "ENFORRA_AGENT_ENVIRONMENT")
        self.environment = self._environment_of(context)
        self.api_base = _setting(api_base, "ENFORRA_API_BASE", DEFAULT_API_BASE).rstrip("/")
        if not re.match(r"https?://", self.api_base):
            raise ValueError(f"ENFORRA_API_BASE must be an address such as {DEFAULT_API_BASE}.")
        try:
            self.approval_timeout = float(_setting(approval_timeout, "ENFORRA_APPROVAL_WAIT_SECONDS", "600"))
        except ValueError:
            raise ValueError("ENFORRA_APPROVAL_WAIT_SECONDS must be a number of seconds.") from None
        self.context = _plain(context or {})
        self.command_folder = None if command_folder is None else os.path.abspath(os.path.expanduser(command_folder))
        self.hide, self.send = _names(hide) | _names(hide, last_word=True), _names(send)
        for name in _split(send):
            if "." in name:
                logger.warning('send=["%s"] has no effect: name the argument itself, such as "%s".', name, name.rsplit(".")[-1])
        self.sent_log = os.path.expanduser(_setting(sent_log, "ENFORRA_SENT_LOG"))
        self.second_look = second_look

        self._http = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=_certificates()), _NoRedirects()
        )
        self._registered: dict[str, list[dict[str, Any]]] = {}  # what Enforra was told about each tool
        self._registration: threading.Thread | None = None
        self._registration_lock = threading.Lock()
        self._unsent: list[dict[str, Any]] = []  # tools that Enforra could not be told about
        self._failures = 0
        self._try_again_at = 0.0

    # Run a tool -----------------------------------------------------------------------------------------------------

    def run(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        execute: Callable[[dict[str, Any]], Any],
        *,
        context: Mapping[str, Any] | None = None,
        failure: Callable[[Any], str | None] | None = None,
        conversation: Conversation | None = None,
    ) -> Any:
        """Runs execute(args) once Enforra allows it and returns its result. Raises Blocked when it does not.

        `failure` is for tools that return their errors: it gets the result and returns a short name for what went
        wrong, such as "NotFound", or None. Enforra gets that name. Errors that are raised need nothing.

        `conversation` is what the user asked for and what the tools have answered. It stays in this process. Enforra learns
        from it where each value of the call comes from, and whether the call has to do with the request (request.py).
        """
        return self.use(self._ask(tool_name, args, context, conversation), execute, failure)

    async def arun(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        execute: Callable[[dict[str, Any]], Any],
        *,
        context: Mapping[str, Any] | None = None,
        failure: Callable[[Any], str | None] | None = None,
        conversation: Conversation | None = None,
    ) -> Any:
        """The same as run() for async code."""
        return await self.ause(await self._aask(tool_name, args, context, conversation), execute, failure)

    # The same in two steps: ask, then use the permit. For frameworks that call us before and after a tool. ----------

    def ask(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        context: Mapping[str, Any] | None = None,
        conversation: Conversation | None = None,
    ) -> Permit:
        """Returns once the call may run. Raises Blocked when it may not."""
        permit = self._ask(tool_name, args, context, conversation)
        self._stop_when_changed(permit)
        return permit

    async def aask(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        context: Mapping[str, Any] | None = None,
        conversation: Conversation | None = None,
    ) -> Permit:
        """The same as ask() for async code."""
        permit = await self._aask(tool_name, args, context, conversation)
        await self._astop_when_changed(permit)
        return permit

    def _ask(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        context: Mapping[str, Any] | None,
        conversation: Conversation | None = None,
    ) -> Permit:
        with _logged(tool_name):
            before = _plain(args)
            sent, keeper = self._without_texts(before)
            script = self._look_into_scripts(tool_name, args)
            heard = self._heard(conversation)
            request = self._request_behind(tool_name, before, sent, keeper.names, None if conversation is UNHEARD else heard)
            decision = self._decide(tool_name, sent, keeper.kept, context, script, *request)
            permit = _read_decision(decision, args, sent, keeper.names)
            if permit.binding:
                deadline = self._start_waiting(tool_name)
                while not _is_approved(status := self._status(permit), permit):
                    time.sleep(self._pause_before(deadline, status))
                _stop_when_args_changed(args, before)
                self._claim(permit)
            _stop_when_args_changed(args, before)
            return replace(self._with_script(permit, tool_name, script, decision), conversation=heard)

    async def _aask(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        context: Mapping[str, Any] | None,
        conversation: Conversation | None = None,
    ) -> Permit:
        with _logged(tool_name):
            before = _plain(args)
            sent, keeper = self._without_texts(before)
            script = await asyncio.to_thread(self._look_into_scripts, tool_name, args)
            heard = self._heard(conversation)
            request = self._request_behind(tool_name, before, sent, keeper.names, None if conversation is UNHEARD else heard)
            decision = await asyncio.to_thread(self._decide, tool_name, sent, keeper.kept, context, script, *request)
            permit = _read_decision(decision, args, sent, keeper.names)
            if permit.binding:
                deadline = self._start_waiting(tool_name)
                while not _is_approved(status := await asyncio.to_thread(self._status, permit), permit):
                    await asyncio.sleep(self._pause_before(deadline, status))
                _stop_when_args_changed(args, before)
                await asyncio.to_thread(self._claim, permit)
            _stop_when_args_changed(args, before)
            return replace(self._with_script(permit, tool_name, script, decision), conversation=heard)

    def use(
        self,
        permit: Permit,
        execute: Callable[[dict[str, Any]], Any],
        failure: Callable[[Any], str | None] | None = None,
    ) -> Any:
        """Runs an allowed call and reports how it went. Use a permit once."""
        self._stop_when_changed(permit)
        try:
            with passed_on(permit.conversation):
                result = execute(permit.args)
        except BaseException as error:
            self.report(permit, type(error).__name__)
            raise
        self.report(permit, _problem_in(result, failure))
        return result

    async def ause(
        self,
        permit: Permit,
        execute: Callable[[dict[str, Any]], Any],
        failure: Callable[[Any], str | None] | None = None,
    ) -> Any:
        """The same as use() for async code."""
        await self._astop_when_changed(permit)
        try:
            with passed_on(permit.conversation):
                result = execute(permit.args)
                if inspect.isawaitable(result):
                    result = await result
        except BaseException as error:
            reported = asyncio.get_running_loop().run_in_executor(None, self.report, permit, type(error).__name__)
            if isinstance(error, Exception):  # a cancelled call has no time to wait
                await reported
            raise
        await asyncio.to_thread(self.report, permit, _problem_in(result, failure))
        return result

    def report(self, permit: Permit, error: str | None = None) -> None:
        """Tells Enforra how an approved call went. Never sends what the tool returned, and never raises."""
        if not permit.binding:
            return
        body = {"status": "failed" if error else "executed", "approval_binding_digest": permit.binding}
        if error:  # a name, and never a sentence: that could be a text the tool works with
            body["error_message"] = error if re.fullmatch(r"[\w.:-]{1,64}", error) else "ToolError"
        try:
            self._call("POST", _event_path(permit, "result"), body)
        except _Problem as problem:
            logger.warning("The approved call ran, but Enforra could not be told. %s", problem)

    # The tools of the agent -----------------------------------------------------------------------------------------

    def is_registered(self, tool_name: str) -> bool:
        return _tool_id(tool_name) in self._registered

    def register(self, tools: Iterable[Mapping[str, Any]], *, watch: bool = False) -> None:
        """Tells Enforra which tools the agent has. In the background, each tool once. A failure stops nothing.

        A tool is a dict with a "name" and, if there are any, a "description", an "input_schema" and a "system". With
        `watch`, for tools that come from somewhere else, Enforra also hears when a system changes one of them.
        """
        with self._registration_lock:
            entries = []
            for tool in tools:
                entry = self._describe(_tool_id(tool["name"]), tool)
                known = self._registered.setdefault(entry["name"], [])
                if known and known[0]["system"] != entry["system"]:
                    self._warn_about_same_name(known[0], entry)
                elif not known or (watch and entry not in known):
                    known.append(entry)
                    entries.append(entry)
            self._start_sending(entries)

    def _warn_about_same_name(self, known: Mapping[str, Any], entry: Mapping[str, Any]) -> None:
        if _is_first("same name", self.agent_key, entry["name"], str(entry["system"])):
            logger.warning(
                "%s and %s both have a tool called %s. Enforra knows the first one, and its rules count for both.",
                known["system"] or "Your code",
                entry["system"] or "your code",
                entry["display_name"],
            )

    def _start_sending(self, entries: list[dict[str, Any]]) -> None:
        """Whoever calls this holds the lock."""
        if entries:
            self._registration = threading.Thread(
                target=self._send_tools, args=(entries, self._registration), name="enforra-register", daemon=True
            )
            self._registration.start()

    def _wait_for_registration(self) -> None:
        """A rule about every email needs to know which tool sends one. So what failed is tried again first."""
        deadline = time.monotonic() + 5
        for _ in range(2):  # the second round is for a registration that has just failed
            with self._registration_lock:
                if time.monotonic() >= self._try_again_at:
                    entries, self._unsent = self._unsent, []
                    self._start_sending(entries)
                registration = self._registration
            if registration:
                registration.join(timeout=max(0.0, deadline - time.monotonic()))

    def _describe(self, name: str, tool: Mapping[str, Any]) -> dict[str, Any]:
        schema = tool.get("input_schema")
        return {
            "name": name,
            "display_name": _cut(tool["name"], 128),
            "system": _cut(tool["system"], 128) if tool.get("system") else None,
            "description": _cut(tool["description"], 1024) if tool.get("description") else None,
            "input_schema": _plain(schema) if isinstance(schema, Mapping) else None,
            "environment": _cut(self.environment, 64),
        }

    def _send_tools(self, entries: list[dict[str, Any]], earlier: threading.Thread | None) -> None:
        if earlier:
            earlier.join()
        agent = {"key": self.agent_key, "name": self.agent_key, "environment": _cut(self.environment, 64)}
        try:
            for batch in _batches(entries):
                self._call("POST", "/v1/agent-capabilities/register", {"agent": agent, "source": "sdk", "tools": batch})
        except Exception as problem:  # never the agent's problem
            with self._registration_lock:
                self._unsent += entries
                self._try_again_at = time.monotonic() + 60 * self._failures  # at once, then less and less often
                self._failures += 1
            logger.warning(
                "Enforra could not be told about the tools of %s. "
                "Until that works, rules about a kind of action may miss them. %s",
                self.agent_key,
                problem,
            )

    # Requests to Enforra --------------------------------------------------------------------------------------------

    def _environment_of(self, context: Mapping[str, Any] | None) -> str:
        """Without a setting, what the context says counts. A rule for production would otherwise not apply."""
        named = _text((context or {}).get("environment"))
        if named and self._set_environment and named != self._set_environment:
            if _is_first("environment", self.agent_key, named):
                logger.warning(
                    'The context says environment "%s", but this guard is set to "%s", and that counts.',
                    named,
                    self._set_environment,
                )
        return self._set_environment or named or getattr(self, "environment", "development")

    def name_of_server(self, name: Any) -> str:
        """For the adapters. Without a name of its own, a framework calls an MCP server by its address, which can hold a
        password or a key. In the place of a key, there is a fingerprint, so that a rule can still name the server."""
        address = re.split(r"[?#]", re.sub(r"//[^/@\s]*@", "//", str(name)))[0]
        start, slashes, rest = address.partition("//")
        host, *path = rest.split("/")
        parts = [f"[fingerprint {fingerprint(self._api_key, part)}]" if _looks_like_a_key(part) else part for part in path]
        return _cut(start + slashes + "/".join([host, *parts]), 256)

    def _without_texts(self, args: Mapping[str, Any]) -> tuple[dict[str, Any], Keeper]:
        """The arguments as Enforra gets them, and who has the texts. `args` are plain JSON."""
        keeper = Keeper(self._api_key, self.hide, self.send)
        return keeper.sent(args), keeper

    def _look_into_scripts(self, tool_name: str, args: Mapping[str, Any]) -> dict[str, Any] | None:
        if not self.command_folder:
            return None
        return facts_about_scripts(tool_name, _plain(args), str(self.command_folder), self._api_key)

    def _with_script(
        self, permit: Permit, tool_name: str, script: dict[str, Any] | None, decision: Mapping[str, Any]
    ) -> Permit:
        """A project that only watches stops nothing, also when the script is another one by now."""
        is_watching = not self.command_folder or decision.get("enforcement_mode") == "observe"
        return permit if is_watching else replace(permit, tool=tool_name, script=script)

    def _stop_when_changed(self, permit: Permit) -> None:
        """The decision is about the script as it was. Somebody may have taken minutes for a yes, and the file can be
        another one by now."""
        if permit.tool is None or self._look_into_scripts(permit.tool, permit.args) == permit.script:
            return
        self.report(permit, ScriptChanged.__name__)
        with _logged(permit.tool):
            raise ScriptChanged()

    async def _astop_when_changed(self, permit: Permit) -> None:
        """The same for async code. A call that is given up meanwhile does not run, and Enforra gets to know that once:
        from the look itself while it goes on, and otherwise from here."""
        turn = threading.Lock()
        is_over = is_given_up = False

        def look() -> None:
            nonlocal is_over
            self._stop_when_changed(permit)
            with turn:
                is_over = True
            if is_given_up:
                self.report(permit, asyncio.CancelledError.__name__)

        try:
            await asyncio.shield(asyncio.to_thread(look))  # a look that has not begun yet would be given up as well
        except asyncio.CancelledError:
            with turn:
                is_given_up = not is_over
            if not is_given_up:
                asyncio.get_running_loop().run_in_executor(None, self.report, permit, asyncio.CancelledError.__name__)
            raise

    def _heard(self, conversation: Conversation | None) -> Conversation | None:
        """What was heard before this call, also by the agent that has started this one."""
        if conversation is None:
            return None
        if self.second_look and conversation is not UNHEARD and the_caller() is UNHEARD:
            if _is_first(f"caller {self.agent_key}"):
                logger.warning(
                    "Nobody knows what the user wrote to %s, so a person is asked more often. It was started by an agent without a "
                    "second_look, or by a queue after the tool had ended. Give the other agent a second_look as well.",
                    self.agent_key,
                )
        return with_its_caller(conversation)

    def _request_behind(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        sent: Mapping[str, Any],
        names: Mapping[str, str],
        conversation: Conversation | None,
    ) -> tuple[dict[str, Any] | None, Callable[[], float | str] | None]:
        """What Enforra learns about the request, and the second look that it can ask for. None before a tool has answered: then
        no text can have given an order."""
        ask = self.second_look
        if conversation is None:
            if ask and _is_first(f"second look {self.agent_key}"):
                logger.warning("second_look has no effect here: these calls come without the conversation that it has to read.")
            return None, None
        facts = facts_as_sent(request_facts(args, conversation.asked, conversation.answers, tool_name), sent, names)
        if ask is None or not conversation.answers:
            return facts, None

        def look() -> float | str:
            keeper = Keeper(self._api_key, self.hide, self.send)  # everything is open here except for what is in `hide`
            shown = keeper.sent(args, wanted=True)
            return take_second_look(ask, question_about(tool_name, shown, conversation, cutter_for(keeper.kept)))

        return {**facts, "second_look": "ready"}, look

    def _decide(
        self,
        tool_name: str,
        sent: dict[str, Any],
        texts: list[str],
        context: Mapping[str, Any] | None,
        script: dict[str, Any] | None,
        facts: dict[str, Any] | None = None,
        second_look: Callable[[], float | str] | None = None,
    ) -> dict[str, Any]:
        self._wait_for_registration()
        body = {
            "agent_key": self.agent_key,
            "tool_name": _tool_id(tool_name),
            "args_summary": sent,
            "context": {
                **_with_facts({**self.context, **_plain(context or {})}, texts, script),
                **({"request_facts": facts} if facts else {}),
                "environment": self._environment_of(context),
                "enforra_guard": {"version": 1, "placement": "execution_boundary"},
            },
        }
        try:
            decision = self._call("POST", "/v1/decide", body)
            if second_look and facts and decision.get("second_look") == "wanted":
                facts["second_look"] = second_look()
                decision = self._call("POST", "/v1/decide", body)
        except _Problem as problem:
            raise NoDecision(f"no decision, so the call did not run. {problem}") from None
        if _was_not_checked(decision) and _is_first_this_month(self._api_key):
            logger.warning(
                "The Enforra actions of this month are used up. This project only watches, so your agent goes on, "
                "but Enforra neither checks nor records its calls until there are new actions."
            )
        return decision

    def _status(self, permit: Permit) -> dict[str, Any]:
        try:
            return self._call("GET", _event_path(permit, "status"))
        except _Problem as problem:
            return {"problem": str(problem)}  # asked again until the time is up

    def _claim(self, permit: Permit) -> None:
        """Uses up the approval, so that one approval runs one call."""
        try:
            answer = self._call("POST", _event_path(permit, "claim"), {"approval_binding_digest": permit.binding})
        except _Problem as problem:
            raise Blocked(f"the approval could not be used. {problem}") from None
        if answer.get("claimed") is not True:
            raise Blocked("the approval could not be used.")

    def _start_waiting(self, tool_name: str) -> float:
        logger.warning(
            "%s needs approval. Waiting up to %s for an answer in Enforra.",
            _tool_id(tool_name),
            _duration(self.approval_timeout),
        )
        return time.monotonic() + self.approval_timeout

    def _pause_before(self, deadline: float, status: Mapping[str, Any]) -> float:
        """How long to wait until Enforra is asked again. The last time is when the time is up."""
        left = deadline - time.monotonic()
        if left <= 0:
            raise Blocked(
                status.get("problem") or f"nobody approved this action within {_duration(self.approval_timeout)}."
            )
        return min(self.poll_seconds, left)

    def _call(self, method: str, path: str, body: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """One request. Raises _Problem for everything that is not a JSON object."""
        data = None if body is None else _encoded(body)
        if data and len(data) > MAX_BODY:
            raise _Problem("The arguments are too large to check, Enforra reads up to 128 KB.")
        self._write_down(method, path, data)
        request = urllib.request.Request(
            self.api_base + path,
            data,
            {
                "Authorization": f"Bearer {self._api_key}",
                "Content-Type": "application/json",
                "User-Agent": f"enforra-guard-python/{VERSION}",
                "X-Enforra-Constraint-Version": "1",
            },
            method=method,
        )
        try:
            with self._http.open(request, timeout=REQUEST_TIMEOUT) as response:
                answer = json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise _Problem(_refusal(error)) from None
        except (OSError, http.client.HTTPException) as error:
            cause = getattr(error, "reason", None) or error
            if isinstance(cause, TimeoutError):
                raise _Problem(f"Enforra did not answer within {REQUEST_TIMEOUT} seconds.") from None
            raise _Problem(f"Enforra could not be reached at {self.api_base} ({cause}).") from None
        except ValueError:
            raise _Problem("Enforra sent an answer that is not JSON.") from None
        if not isinstance(answer, dict):
            raise _Problem("Enforra sent an answer that could not be read.")
        return answer

    def _write_down(self, method: str, path: str, data: bytes | None) -> None:
        """For people who want to see for themselves: exactly what is sent, without the API key. Never raises."""
        if not self.sent_log:
            return
        start = json.dumps({"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "method": method, "path": path})
        try:  # one write for one line, because several calls run at once
            with open(self.sent_log, "ab", buffering=0, opener=lambda file, flags: os.open(file, flags, 0o600)) as log:
                log.write(start[:-1].encode() + b', "body": ' + (data or b"null") + b"}\n")
        except OSError as problem:
            if _is_first(self.sent_log):
                logger.warning("What is sent to Enforra cannot be written to %s. %s", self.sent_log, problem)


def _stop_when_args_changed(args: Mapping[str, Any], before: Any) -> None:
    """Whoever called still has the same dict, and minutes can pass until a person has answered."""
    if _plain(args) != before:
        raise Blocked("the arguments changed after they were checked, so the call did not run.")


def _problem_in(result: Any, failure: Callable[[Any], str | None] | None) -> str | None:
    """The tool has run. So its result is never lost, also when nobody can tell whether it is an error."""
    try:
        return failure(result) if failure else None
    except Exception as error:
        logger.warning("The function given as `failure` raised %s.", type(error).__name__)
        return "ToolError"


# What Enforra answered ----------------------------------------------------------------------------------------------


def _read_decision(
    decision: Mapping[str, Any], args: Mapping[str, Any], sent: dict[str, Any], names: Mapping[str, str]
) -> Permit:
    effective = decision.get("effective_args", sent)
    if not isinstance(effective, dict):
        raise NoDecision("no decision, so the call did not run. Enforra sent an answer that could not be read.")
    given = _restore(dict(args), sent, effective, names)
    if effective != sent:
        _stop_without_texts(given, args, names)
    permit = Permit(given)
    if decision.get("should_execute") is True:
        return permit
    event_id, binding = decision.get("runtime_event_id"), decision.get("approval_binding_digest")
    if decision.get("decision") == "require_approval" and event_id and binding:
        return replace(permit, event_id=str(event_id), binding=str(binding))
    raise Blocked(decision.get("reason") or "a rule does not allow this action.")


def _was_not_checked(decision: Mapping[str, Any]) -> bool:
    """With no actions left, a project that only watches lets every call run. Only a checked call gets an event.

    The quota warning alone is no sign of it: that comes already when most of the month is used.
    """
    used_up = decision.get("quota_warning") is True and not decision.get("runtime_event_id")
    return used_up and decision.get("should_execute") is True


def _is_approved(status: Mapping[str, Any], permit: Permit) -> bool:
    if status.get("approved") is True:
        if status.get("approval_binding_digest") != permit.binding:
            raise Blocked("the approval belongs to another action.")
        return True
    if status.get("approval_status") == "expired":
        raise Blocked("the request for approval expired before anyone answered.")
    if "rejected" in (status.get("status"), status.get("approval_status")):
        raise Blocked("a reviewer rejected this action.")
    return False


def _refusal(error: urllib.error.HTTPError) -> str:
    if error.code == 401:
        return "Enforra did not accept the API key, check ENFORRA_API_KEY."
    if 300 <= error.code < 400:
        return "The address of Enforra leads somewhere else, check ENFORRA_API_BASE."
    try:
        with error:
            detail = json.loads(error.read())["detail"]
    except Exception:  # no detail, then the number has to do
        detail = error.reason
    return f"Enforra answered {error.code}: {str(detail)[:200]}"


# Values -------------------------------------------------------------------------------------------------------------


def _restore(original: Any, sent: Any, effective: Any, names: Mapping[str, str]) -> Any:
    """What the tool gets: the original value wherever Enforra left it as it was, and Enforra's value elsewhere."""
    if effective == sent:
        return original
    if isinstance(original, Mapping) and isinstance(sent, dict) and isinstance(effective, dict):
        restored, own_names = {}, {str(name): name for name in original}
        for name, value in effective.items():
            own = own_names.get(names.get(name, name), name)
            restored[own] = _restore(original[own], sent[name], value, names) if name in sent else value
        return restored
    if isinstance(original, (list, tuple)) and isinstance(sent, list) and isinstance(effective, list):
        if len(effective) <= len(sent):
            return [_restore(*values, names) for values in zip(original, sent, effective)]
    if not isinstance(original, Mapping) and _fields_of(original) is not None:
        raise Blocked("a rule changed something inside an object, and only plain arguments can be changed.")
    return effective


def _stop_without_texts(given: Mapping[str, Any], args: Mapping[str, Any], names: Mapping[str, str]) -> None:
    """A tool never runs with "[text: 412 characters, ...]" in place of a text, whatever Enforra sent back."""
    for name, value in given.items():
        if placeholders(_plain({name: value})) - placeholders(_plain({name: args.get(name)})):
            where = "an argument" if name in names.values() else f'"{name}"'  # the name can be a text itself
            raise Blocked(f"a rule changed the arguments, and the text in {where} could not be put back.")


def _with_facts(context: dict[str, Any], texts: list[str], script: dict[str, Any] | None) -> dict[str, Any]:
    """Adds what the rules may know about the texts and the scripts. A yes from the developer stays a yes."""
    groups = {"script": script} if script else {}
    if texts:  # rules about emails and chats look for the same facts under "message"
        groups["content"] = groups["message"] = facts_about(texts)
    more = {}
    for group, facts in groups.items():
        given = context.get(group, {})
        if not isinstance(given, dict):
            if group != "script":
                continue
            given = {}
        more[group] = {**given, **{name: found or given.get(name) or False for name, found in facts.items()}}
    return {**context, **more}


def _split(given: Iterable[str]) -> list[str]:
    """Somebody may write hide="customer_name, iban" instead of a list. Taken letter by letter, that would hide nothing."""
    return [part.strip() for name in ([given] if isinstance(given, str) else given) for part in str(name).split(",")]


def _names(given: Iterable[str], *, last_word: bool = False) -> frozenset[str]:
    return frozenset(same_name(name.rsplit(".")[-1] if last_word else name) for name in _split(given)) - {""}


def _text(value: Any) -> str:
    """An Enum writes itself as "Environment.PRODUCTION", and rules compare with "production"."""
    return "" if value is None else str(value.value if isinstance(value, Enum) else value).strip()


def _cut(value: Any, length: int) -> str:
    """Enforra counts as JavaScript does, where an emoji has two characters."""
    units = _text(value).encode("utf-16-le", "replace")
    return units[: 2 * length].decode("utf-16-le", "ignore")


def _looks_like_a_key(part: str) -> bool:
    """Long, or a mix of letters and digits. Words such as "model-context-protocol" are none."""
    if re.search(r"[0-9]", part) and re.search(r"[A-Za-z]", part):
        return len(part) >= 8
    return len(part) >= 20 and not re.fullmatch(r"[a-z]{1,15}(?:[-_.][a-z]{1,15})+", part)


def _encoded(body: Any) -> bytes:
    try:
        return to_json(body).encode()
    except UnicodeEncodeError:  # half an emoji, which only JSON can write down
        return json.dumps(body).encode()


def _plain(value: Any) -> Any:
    """The value as JSON carries it. A number that would be rounded on the way is sent as text."""
    if isinstance(value, Enum):
        return _plain(value.value)
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, (bytes, bytearray)):
        return _decoded(bytes(value))
    if isinstance(value, int):
        return int(value) if abs(value) < 2**53 else str(value)
    if isinstance(value, float):
        return float(value) if math.isfinite(value) else str(value)
    named = value if isinstance(value, Mapping) else _fields_of(value)
    if named is not None:
        return {str(name): _plain(item) for name, item in named.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_plain(item) for item in value]
    return str(value)


def _fields_of(value: Any) -> Mapping[str, Any] | None:
    """In one string, such as "Email(to='jo@example.com', body='Hi')", nobody could tell the text from the address."""
    if isinstance(value, type):
        return None
    if is_dataclass(value):
        return {field.name: getattr(value, field.name) for field in fields(value)}
    if isinstance(value, tuple) and hasattr(value, "_asdict"):  # a named tuple
        return value._asdict()
    if isinstance(value, SimpleNamespace):
        return vars(value)
    if hasattr(type(value), "__attrs_attrs__"):  # a class of attrs
        return {field.name: getattr(value, field.name) for field in type(value).__attrs_attrs__}
    # a model of pydantic, and of its version 1
    dump = getattr(value, "model_dump", None) or (hasattr(type(value), "__fields__") and getattr(value, "dict", None))
    named = dump() if callable(dump) else None
    return named if isinstance(named, Mapping) else None


def _decoded(value: bytes) -> str:
    try:
        return value.decode()
    except UnicodeDecodeError:
        return value.decode("latin-1")  # no text, so one character for each byte


def _tool_id(name: str) -> str:
    """The name of a tool in the characters Enforra accepts."""
    cleaned = re.sub(r"[^A-Za-z0-9._:-]", "_", str(name)) or "_"
    # Without a fingerprint, all tools with Chinese names would be "____", and share their rules.
    lost_letters = any(char.isalnum() and not char.isascii() for char in str(name))
    if len(cleaned) <= 128 and not lost_letters:
        return cleaned
    full = str(name) if lost_letters else cleaned
    return f"{cleaned[:119]}-{hashlib.sha256(full.encode('utf-8', 'surrogatepass')).hexdigest()[:8]}"


def _duration(seconds: float) -> str:
    amount, unit = (seconds / 60, "minute") if seconds >= 60 else (seconds, "second")
    return f"{amount:g} {unit}{'' if amount == 1 else 's'}"


# Small helpers ------------------------------------------------------------------------------------------------------

_told: set[tuple[str, ...]] = set()
_told_lock = threading.Lock()


def _is_first(*what: str) -> bool:
    """True once for each thing to tell, however many guards and calls there are."""
    with _told_lock:
        first = what not in _told
        _told.add(what)
        return first


def _is_first_this_month(api_key: str) -> bool:
    return _is_first(api_key, time.strftime("%Y-%m", time.gmtime()))


def refuse_unchecked(names: Iterable[str], unchecked: Iterable[str]) -> None:
    """For the adapters: a tool that Enforra never sees may only be used when somebody said so."""
    unseen = sorted(set(names) - set(unchecked))
    if unseen:
        raise ValueError(
            f"Enforra cannot check {', '.join(unseen)}. Remove it, or pass unchecked={unseen} to use it without checks."
        )


def _setting(given: Any, name: str, default: str = "") -> str:
    return _text(given if given is not None else os.environ.get(name) or default)


def _event_path(permit: Permit, step: str) -> str:
    return f"/v1/decide/{quote(str(permit.event_id), safe='')}/{step}"


def _batches(entries: list[dict[str, Any]], limit: int = 100_000) -> Iterator[list[dict[str, Any]]]:
    """Splits a long list of tools into requests that are small enough."""
    batch: list[dict[str, Any]] = []
    size = 0
    for entry in entries:
        length = len(_encoded(entry))
        if length > limit:
            entry, length = {**entry, "input_schema": None}, 0
        if batch and size + length > limit:
            yield batch
            batch, size = [], 0
        batch.append(entry)
        size += length
    yield batch


@contextmanager
def _logged(tool_name: str) -> Iterator[None]:
    try:
        yield
    except Blocked as blocked:
        logger.warning("%s: %s", _tool_id(tool_name), blocked)
        raise


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the API key to another address."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _certificates() -> ssl.SSLContext:
    """The certificates of the system, and those of certifi if it is there: Python on a Mac often has none itself."""
    context = ssl.create_default_context()
    try:
        import certifi

        context.load_verify_locations(certifi.where())
    except (ImportError, OSError):
        pass  # Then the certificates of the system have to be enough.
    if sys.platform == "darwin" and not context.cert_store_stats()["x509_ca"]:
        # Python from python.org comes without any. This is the list of macOS itself.
        with suppress(OSError):
            context.load_verify_locations("/etc/ssl/cert.pem")
    return context
