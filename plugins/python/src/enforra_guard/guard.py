"""The steps around one tool call: decide, wait for a person, claim, run, report.

Nothing runs without a clear yes from Enforra. Everything else stops the call: a rule, no connection, an answer that
cannot be read, an approval that belongs to another action. Only the standard library is used.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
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
from dataclasses import dataclass, replace
from typing import Any
from urllib.parse import quote

VERSION = "0.1.1"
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


class _Problem(Exception):
    """A request to Enforra that did not work, and why."""


@dataclass(frozen=True)
class Permit:
    """Leave to run a tool call once, with exactly these arguments."""

    args: dict[str, Any]
    # Only set when a person approved the call. Enforra then wants to hear how it went.
    event_id: str | None = None
    binding: str | None = None


class Guard:
    """Asks Enforra about the tool calls of one agent.

    What is not given here is read from the environment: ENFORRA_API_KEY, ENFORRA_AGENT_KEY,
    ENFORRA_AGENT_ENVIRONMENT, ENFORRA_API_BASE and ENFORRA_APPROVAL_WAIT_SECONDS.

    agent_key         a fixed name for this agent, such as "support-agent"
    environment       "development" unless you say otherwise
    approval_timeout  how many seconds a call waits for a person, 600 unless you say otherwise
    context           facts about every call that your rules look at, such as {"team": "billing"}
    hide              names of arguments whose value never leaves this process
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
        hide: Iterable[str] = (),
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
        self.environment = _setting(environment, "ENFORRA_AGENT_ENVIRONMENT", "development")
        self.api_base = _setting(api_base, "ENFORRA_API_BASE", DEFAULT_API_BASE).rstrip("/")
        if not re.match(r"https?://", self.api_base):
            raise ValueError(f"ENFORRA_API_BASE must be an address such as {DEFAULT_API_BASE}.")
        try:
            self.approval_timeout = float(_setting(approval_timeout, "ENFORRA_APPROVAL_WAIT_SECONDS", "600"))
        except ValueError:
            raise ValueError("ENFORRA_APPROVAL_WAIT_SECONDS must be a number of seconds.") from None
        self.context = _plain(context or {})
        self.hide = frozenset(hide)

        self._http = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=_certificates()), _NoRedirects()
        )
        self._registered: set[str] = set()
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
    ) -> Any:
        """Runs execute(args) once Enforra allows it and returns its result. Raises Blocked when it does not.

        `failure` is for tools that return their errors: it gets the result and returns a short name for what went
        wrong, or None. Errors that are raised need nothing.
        """
        return self.use(self.ask(tool_name, args, context), execute, failure)

    async def arun(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        execute: Callable[[dict[str, Any]], Any],
        *,
        context: Mapping[str, Any] | None = None,
        failure: Callable[[Any], str | None] | None = None,
    ) -> Any:
        """The same as run() for async code."""
        return await self.ause(await self.aask(tool_name, args, context), execute, failure)

    # The same in two steps: ask, then use the permit. For frameworks that call us before and after a tool. ----------

    def ask(self, tool_name: str, args: Mapping[str, Any], context: Mapping[str, Any] | None = None) -> Permit:
        """Returns once the call may run. Raises Blocked when it may not."""
        with _logged(tool_name):
            sent = self._sent(args)
            permit = _read_decision(self._decide(tool_name, sent, context), args, sent)
            if permit.binding:
                deadline = self._start_waiting(tool_name)
                while not _is_approved(status := self._status(permit), permit):
                    self._stop_when_late(deadline, status)
                    time.sleep(self.poll_seconds)
                self._claim(permit)
            return permit

    async def aask(self, tool_name: str, args: Mapping[str, Any], context: Mapping[str, Any] | None = None) -> Permit:
        """The same as ask() for async code."""
        with _logged(tool_name):
            sent = self._sent(args)
            permit = _read_decision(await asyncio.to_thread(self._decide, tool_name, sent, context), args, sent)
            if permit.binding:
                deadline = self._start_waiting(tool_name)
                while not _is_approved(status := await asyncio.to_thread(self._status, permit), permit):
                    self._stop_when_late(deadline, status)
                    await asyncio.sleep(self.poll_seconds)
                await asyncio.to_thread(self._claim, permit)
            return permit

    def use(
        self,
        permit: Permit,
        execute: Callable[[dict[str, Any]], Any],
        failure: Callable[[Any], str | None] | None = None,
    ) -> Any:
        """Runs an allowed call and reports how it went. Use a permit once."""
        try:
            result = execute(permit.args)
        except BaseException as error:
            self.report(permit, type(error).__name__)
            raise
        self.report(permit, failure(result) if failure else None)
        return result

    async def ause(
        self,
        permit: Permit,
        execute: Callable[[dict[str, Any]], Any],
        failure: Callable[[Any], str | None] | None = None,
    ) -> Any:
        """The same as use() for async code."""
        try:
            result = execute(permit.args)
            if inspect.isawaitable(result):
                result = await result
        except BaseException as error:
            reported = asyncio.get_running_loop().run_in_executor(None, self.report, permit, type(error).__name__)
            if isinstance(error, Exception):  # a cancelled call has no time to wait
                await reported
            raise
        await asyncio.to_thread(self.report, permit, failure(result) if failure else None)
        return result

    def report(self, permit: Permit, error: str | None = None) -> None:
        """Tells Enforra how an approved call went. Never sends what the tool returned, and never raises."""
        if not permit.binding:
            return
        body = {"status": "failed" if error else "executed", "approval_binding_digest": permit.binding}
        if error:
            body["error_message"] = error[:200]
        try:
            self._call("POST", _event_path(permit, "result"), body)
        except _Problem as problem:
            logger.warning("The approved call ran, but Enforra could not be told. %s", problem)

    # The tools of the agent -----------------------------------------------------------------------------------------

    def is_registered(self, tool_name: str) -> bool:
        return _tool_id(tool_name) in self._registered

    def register(self, tools: Iterable[Mapping[str, Any]]) -> None:
        """Tells Enforra which tools the agent has. In the background, each tool once. A failure stops nothing.

        A tool is a dict with a "name" and, if there are any, a "description", an "input_schema" and a "system".
        """
        with self._registration_lock:
            new = {_tool_id(tool["name"]): tool for tool in tools if not self.is_registered(tool["name"])}
            self._registered.update(new)
            self._start_sending([self._describe(name, tool) for name, tool in new.items()])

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
            "display_name": str(tool["name"])[:128],
            "system": str(tool["system"])[:128] if tool.get("system") else None,
            "description": str(tool["description"])[:1024] if tool.get("description") else None,
            "input_schema": _plain(schema) if isinstance(schema, Mapping) else None,
            "environment": self.environment[:64],
        }

    def _send_tools(self, entries: list[dict[str, Any]], earlier: threading.Thread | None) -> None:
        if earlier:
            earlier.join()
        agent = {"key": self.agent_key, "name": self.agent_key, "environment": self.environment[:64]}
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

    def _sent(self, args: Mapping[str, Any]) -> dict[str, Any]:
        """The arguments as Enforra gets them: plain JSON, and a fingerprint in place of what is hidden."""
        return {
            str(name): self._fingerprint(value) if name in self.hide else _plain(value)
            for name, value in args.items()
        }

    def _fingerprint(self, value: Any) -> str:
        """Lets a reviewer and Enforra tell two hidden values apart. Nobody can guess the value from it without the key."""
        text = value if isinstance(value, str) else json.dumps(_plain(value), sort_keys=True)
        digest = hmac.new(self._api_key.encode(), text.encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()
        return f"[hidden: {len(text)} characters, fingerprint {digest[:16]}]"

    def _decide(self, tool_name: str, sent: dict[str, Any], context: Mapping[str, Any] | None) -> dict[str, Any]:
        self._wait_for_registration()
        body = {
            "agent_key": self.agent_key,
            "tool_name": _tool_id(tool_name),
            "args_summary": sent,
            "context": {
                **self.context,
                **_plain(context or {}),
                "environment": self.environment,
                "enforra_guard": {"version": 1, "placement": "execution_boundary"},
            },
        }
        try:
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

    def _stop_when_late(self, deadline: float, status: Mapping[str, Any]) -> None:
        if time.monotonic() >= deadline:
            raise Blocked(
                status.get("problem") or f"nobody approved this action within {_duration(self.approval_timeout)}."
            )

    def _call(self, method: str, path: str, body: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """One request. Raises _Problem for everything that is not a JSON object."""
        data = None if body is None else json.dumps(body).encode()
        if data and len(data) > MAX_BODY:
            raise _Problem("The arguments are too large to check, Enforra reads up to 128 KB.")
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


# What Enforra answered ----------------------------------------------------------------------------------------------


def _read_decision(decision: Mapping[str, Any], args: Mapping[str, Any], sent: dict[str, Any]) -> Permit:
    effective = decision.get("effective_args", sent)
    if not isinstance(effective, dict):
        raise NoDecision("no decision, so the call did not run. Enforra sent an answer that could not be read.")
    permit = Permit(_restore(dict(args), sent, effective))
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


def _restore(original: Any, sent: Any, effective: Any) -> Any:
    """What the tool gets: the original value wherever Enforra left it as it was, and Enforra's value elsewhere."""
    if effective == sent:
        return original
    if isinstance(original, Mapping) and isinstance(sent, dict) and isinstance(effective, dict):
        return {
            name: _restore(original[name], sent[name], value) if name in original and name in sent else value
            for name, value in effective.items()
        }
    if isinstance(original, (list, tuple)) and isinstance(sent, list) and isinstance(effective, list):
        if len(effective) <= len(sent):
            return [_restore(*values) for values in zip(original, sent, effective)]
    return effective


def _plain(value: Any) -> Any:
    """The value as JSON carries it. A number that would be rounded on the way is sent as text."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return int(value) if abs(value) < 2**53 else str(value)
    if isinstance(value, float):
        return float(value) if math.isfinite(value) else str(value)
    if isinstance(value, Mapping):
        return {str(name): _plain(item) for name, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_plain(item) for item in value]
    return str(value)


def _tool_id(name: str) -> str:
    """The name of a tool in the characters Enforra accepts."""
    cleaned = re.sub(r"[^A-Za-z0-9._:-]", "_", str(name)) or "_"
    if len(cleaned) <= 128:
        return cleaned
    return f"{cleaned[:119]}-{hashlib.sha256(cleaned.encode()).hexdigest()[:8]}"


def _duration(seconds: float) -> str:
    amount, unit = (seconds / 60, "minute") if seconds >= 60 else (seconds, "second")
    return f"{amount:g} {unit}{'' if amount == 1 else 's'}"


# Small helpers ------------------------------------------------------------------------------------------------------

_told: set[tuple[str, str]] = set()
_told_lock = threading.Lock()


def _is_first_this_month(api_key: str) -> bool:
    """True once a month for each API key, however many guards and calls there are."""
    month = (api_key, time.strftime("%Y-%m", time.gmtime()))
    with _told_lock:
        first = month not in _told
        _told.add(month)
        return first


def refuse_unchecked(names: Iterable[str], unchecked: Iterable[str]) -> None:
    """For the adapters: a tool that Enforra never sees may only be used when somebody said so."""
    unseen = sorted(set(names) - set(unchecked))
    if unseen:
        raise ValueError(
            f"Enforra cannot check {', '.join(unseen)}. Remove it, or pass unchecked={unseen} to use it without checks."
        )


def _setting(given: Any, name: str, default: str = "") -> str:
    return str(given if given is not None else os.environ.get(name) or default).strip()


def _event_path(permit: Permit, step: str) -> str:
    return f"/v1/decide/{quote(str(permit.event_id), safe='')}/{step}"


def _batches(entries: list[dict[str, Any]], limit: int = 100_000) -> Iterator[list[dict[str, Any]]]:
    """Splits a long list of tools into requests that are small enough."""
    batch: list[dict[str, Any]] = []
    size = 0
    for entry in entries:
        length = len(json.dumps(entry))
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
