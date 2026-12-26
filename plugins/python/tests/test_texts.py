"""What stays on this computer and what Enforra gets. All of it is read from the requests that the stand-in received."""

from __future__ import annotations

import asyncio
import json
import os
import re
import stat
import time
from collections import namedtuple
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from enforra_guard import Blocked, Guard
from fake_enforra import ALLOW, API_KEY, BLOCK, approval

# Read by the tests of all three plugins. A package from PyPI comes without it.
VECTORS = Path(__file__).parents[2] / "test-vectors" / "texts.json"
if not VECTORS.exists():
    pytest.skip("The test vectors are in the repository, not in this package.", allow_module_level=True)
vectors = json.loads(VECTORS.read_text(encoding="utf-8"))

MARKER = "MARKER"
FACTS = ("credentials", "secrets", "payment_card", "bank_account", "government_id")


def facts(*found: str) -> dict[str, bool]:
    return {f"contains_{name}": name in found for name in FACTS}


@pytest.fixture(params=["sync", "async"])
def run(request):
    """Runs one call the sync way or the async way. Unless the test has a tool of its own, it returns what the tool got."""

    def start(guard: Guard, args: Any, tool: Any = lambda given: given, **more: Any) -> Any:
        if request.param == "sync":
            return guard.run("send_email", args, tool, **more)
        return asyncio.run(guard.arun("send_email", args, tool, **more))

    return start


def ask(enforra: Any, args: Any, **settings: Any) -> tuple[Any, Any]:
    """What Enforra got: the arguments and the context."""
    Guard("a", **settings).run("send_email", args, lambda given: None)
    body = enforra.bodies("decide")[-1]
    return body["args_summary"], body["context"]


# The vectors ----------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("vector", vectors["values"], ids=lambda vector: f"{vector['name']}={str(vector['value'])[:20]!r}")
def test_a_value(enforra, vector):
    name, value = vector["name"], vector["value"]
    sent = ask(enforra, {name: value})[0][name]
    if vector["becomes"] == "sent":
        assert sent == value
    else:
        for one, text in zip(sent, value) if isinstance(value, list) else [(sent, value)]:
            assert re.fullmatch(rf"\[text: {len(text)} characters, fingerprint [0-9a-f]{{16}}\]", one)


@pytest.mark.parametrize("vector", vectors["calls"], ids=lambda vector: vector["about"])
def test_a_call(enforra, vector):
    settings = {name: vector[name] for name in ("hide", "send") if name in vector}
    assert ask(enforra, vector["args"], api_key=vectors["api_key"], **settings)[0] == vector["sent"]


# No text leaves -------------------------------------------------------------------------------------------------------

EVERYWHERE = {
    "to": ["jane@example.com"],
    "amount": 75,
    "subject": f"{MARKER} 1",
    "htmlBody": f"<p>{MARKER} 2</p>",
    "messages": [{"role": "user", "content": f"{MARKER} 3"}, {"content": [{"type": "text", "text": f"{MARKER} 4"}]}],
    "options": {"footer": {"note": f"{MARKER} 5", "raw": "x" * 130 + MARKER}, "comments": [[f"{MARKER} 6"]]},
    "description": {"en": f"{MARKER} 7"},
    "payload": json.dumps({"id": 7, "note": f"{MARKER} 8", "more": json.dumps([{"reply": f"{MARKER} 9"}])}),
    "email": f"Dear Jane,\n{MARKER} 10",
    "anything": f"One line\n{MARKER} 11",
    "names": {f"{MARKER} 12 " + "y" * 120: True},
    "file": f"One line\n{MARKER} 13".encode(),
    "content": b"\xff\xfe" + f"{MARKER} 14".encode(),
}


@pytest.mark.parametrize(
    ("rule", "runs_it"),
    [(ALLOW, True), (approval("pending", "approved"), True), (BLOCK, False), (approval("rejected"), False), ({"http": 503}, False)],
)
def test_no_text_leaves(enforra, run, rule, runs_it, caplog):
    """Whatever Enforra decides, also when it hears of the tool for the first time, and when the tool fails."""
    enforra.rules["send_email"] = rule
    guard = Guard("a", context={"team": "support"})
    guard.register([{"name": "send_email", "description": "Send an email.", "input_schema": {"type": "object"}}])

    def broken(args: Any) -> Any:
        raise LookupError(f"could not send {args['subject']}")

    ended = []
    for more in ({}, {"failure": lambda args: f"could not send {args['subject']}"}, {"tool": broken}):
        try:
            assert run(guard, EVERYWHERE, **more) == EVERYWHERE
            ended.append("returned")
        except LookupError:
            ended.append("failed")
        except Blocked:
            ended.append("blocked")
    assert ended == (["returned", "returned", "failed"] if runs_it else ["blocked"] * 3)
    assert len(enforra.bodies("decide")) == 3 and enforra.registered()
    everything = json.dumps([enforra.requests, enforra.headers]) + caplog.text
    assert MARKER not in everything
    assert str(list(MARKER.encode()))[1:-1] not in everything  # nor as the numbers of its letters


def test_an_error_is_told_by_its_name_only(enforra, run):
    enforra.rules["send_email"] = approval("approved")
    for problem, told in [("NotFound", "NotFound"), ("http_404", "http_404"), ("no customer Jane", "ToolError"), ("x" * 65, "ToolError")]:
        run(Guard("a"), {}, failure=lambda _, problem=problem: problem)
        assert enforra.bodies("result")[-1]["error_message"] == told


@dataclass
class Email:
    to: str
    body: str


Note = namedtuple("Note", "path note")


class Model:
    """As pydantic makes them."""

    def __init__(self, **values: Any) -> None:
        self.__dict__.update(values)

    def model_dump(self) -> dict[str, Any]:
        return dict(vars(self))


def test_objects_are_read_field_by_field(enforra):
    """In one string, "Email(to='jane@example.com', body='Hi')", nobody could tell the text from the address."""
    args = {"email": Email("jane@example.com", MARKER), "link": Note("/a.txt", MARKER), "to": [Model(id=7, text=MARKER)]}
    seen = []
    Guard("a").run("send_email", args, seen.append)
    sent = enforra.bodies("decide")[0]["args_summary"]
    assert (sent["email"]["to"], sent["link"]["path"], sent["to"][0]["id"]) == ("jane@example.com", "/a.txt", 7)
    assert MARKER not in json.dumps(enforra.requests)
    assert seen[0]["email"] is args["email"] and seen[0] == args


# The tool gets everything ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize("rule", [ALLOW, approval("pending", "approved")])
def test_the_tool_gets_the_texts(enforra, run, rule):
    enforra.rules["send_email"] = rule
    assert run(Guard("a", hide=["to"]), EVERYWHERE) == EVERYWHERE


@pytest.mark.parametrize("rule", [ALLOW, approval("approved")])
def test_a_limit_next_to_a_text(enforra, run, rule):
    long_name = "z" * 130
    args = {"amount": 900, "note": "Hi", "order": {"amount": 900, long_name: "a", "lines": ["b", "c"], 7: "\n"}}

    def limited(body: dict[str, Any]) -> dict[str, Any]:
        sent = body["args_summary"]
        return {**sent, "amount": 500, "order": {**sent["order"], "amount": 500, "lines": sent["order"]["lines"][:1]}}

    enforra.rules["send_email"] = {**rule, "effective_args": limited}
    assert run(Guard("a"), args) == {
        "amount": 500, "note": "Hi", "order": {"amount": 500, long_name: "a", "lines": ["b"], 7: "\n"}
    }


@pytest.mark.parametrize("rule", [ALLOW, approval("approved")])
@pytest.mark.parametrize(
    ("change", "name"),
    [
        (lambda sent: {**sent, "note": sent["body"]}, "note"),  # another text
        (lambda sent: {**sent, "body": sent["body"][:22]}, "body"),  # cut off
        (lambda sent: {**sent, "body": sent["body"] + " Bye"}, "body"),
        (lambda sent: {**sent, "list": sent["list"][1:]}, "list"),  # a list without its first text
        (lambda sent: {**sent, "payload": sent["payload"].replace("7", "8")}, "payload"),
        (lambda sent: {**sent, "new": sent["hidden"]}, "new"),
    ],
)
def test_a_tool_never_gets_a_placeholder(enforra, run, rule, change, name):
    args = {"note": "Hi", "body": "Hello", "list": ["a\na", "b\nb"], "payload": '{"id":7,"text":"x"}', "hidden": "y"}
    enforra.rules["send_email"] = {**rule, "effective_args": lambda body: change(body["args_summary"])}
    runs: list[Any] = []
    with pytest.raises(Blocked, match=rf'a rule changed the arguments, and the text in "{name}" could not be put back\.'):
        run(Guard("a", hide=["hidden"]), args, runs.append)
    assert runs == [] and enforra.steps() == ["decide"]


def test_a_name_that_is_a_text_itself_is_not_in_the_reason(enforra, run, caplog):
    name = f"{MARKER} {'y' * 130}"
    changed = lambda body: {key: f"{value}!" for key, value in body["args_summary"].items()}  # noqa: E731
    enforra.rules["send_email"] = {**ALLOW, "effective_args": changed}
    with pytest.raises(Blocked, match="the text in an argument could not be put back"):
        run(Guard("a"), {name: "Hello\nJane"})
    assert MARKER not in caplog.text


def test_a_text_about_a_placeholder_is_a_text(enforra, run):
    """An agent may write about what it has read in Enforra."""
    args = {"title": "[text: 7 characters, fingerprint 0123456789abcdef]", "body": "[hidden: 7 cards]", "amount": 9}
    enforra.rules["send_email"] = {**ALLOW, "effective_args": lambda body: {**body["args_summary"], "amount": 5}}
    assert run(Guard("a"), args) == {**args, "amount": 5}


def test_an_object_that_a_rule_changes_stops_the_call(enforra, run):
    enforra.rules["send_email"] = {**ALLOW, "effective_args": {"email": {"to": "joe@example.com", "body": "x"}}}
    with pytest.raises(Blocked, match="a rule changed something inside an object"):
        run(Guard("a"), {"email": Email("jane@example.com", "Hi")})


# What Enforra learns about the texts ----------------------------------------------------------------------------------


def test_facts_go_where_the_rules_look(enforra, run):
    run(Guard("a"), {"body": "password: hunter2"})
    context = enforra.bodies("decide")[0]["context"]
    assert context["content"] == context["message"] == facts("credentials", "secrets")
    assert "hunter2" not in json.dumps(enforra.requests)


def test_facts_are_about_everything_that_stayed_here(enforra):
    assert ask(enforra, {"subject": "Hi", "body": "4111 1111 1111 1111"})[1]["content"] == facts("payment_card")
    assert ask(enforra, {"card": 4111111111111111}, hide=["card"])[1]["content"] == facts("payment_card")
    assert ask(enforra, {"to": "x", "payload": '{"note":"123-45-6789"}'})[1]["content"] == facts("government_id")


def test_without_a_text_there_are_no_facts(enforra):
    for args, settings in [({"amount": 7, "body": ""}, {}), ({"body": "password: hunter2"}, {"send": ["body"]})]:
        assert not {"content", "message"} & set(ask(enforra, args, **settings)[1])


def test_what_the_developer_says_is_kept(enforra):
    given = {"contains_pii": True, "contains_payment_card": True, "contains_credentials": False, "language": "en"}
    context = {"content": given, "message": {"recipient_scope": "external"}, "team": "billing"}
    sent = ask(enforra, {"body": "password: hunter2"}, context=context)[1]
    found = facts("credentials", "secrets")
    assert sent["content"] == {**found, "contains_pii": True, "contains_payment_card": True, "language": "en"}
    assert sent["message"] == {**found, "recipient_scope": "external"} and sent["team"] == "billing"


@pytest.mark.parametrize("given", ["my own", ["a"], 7, None])
def test_a_context_that_is_no_object_is_left_alone(enforra, given):
    sent = ask(enforra, {"body": "password: hunter2"}, context={"content": given})[1]
    assert sent["content"] == given and sent["message"]["contains_credentials"] is True


@pytest.mark.parametrize("piece", ["Thank you for your order 12345. ", "password: ", "4111 1111 1111 1112 ", "eyJ", "://a:", '{"a":"', "\\\""])
def test_a_text_of_5_megabytes(enforra, piece):
    """The time grows with the length and no faster, also for a text that is made to be slow."""
    text = (piece * (5_000_000 // len(piece)))[:-20] + " IBAN DE89370400440532013000"
    started = time.monotonic()
    args, context = ask(enforra, {"body": text})
    assert args["body"].startswith(f"[text: {len(text)} characters") and context["content"]["contains_bank_account"] is True
    assert time.monotonic() - started < 30  # about one second on an idle computer


# Settings and the sent log --------------------------------------------------------------------------------------------


def test_one_name_needs_no_list(enforra):
    assert ask(enforra, {"body": "Hi", "ssn": "7"}, send="body", hide="ssn")[0] == {"body": "Hi", "ssn": ask(enforra, {"ssn": "7"}, hide=["ssn"])[0]["ssn"]}


def lines(file: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]


@pytest.mark.parametrize("way", ["argument", "environment"])
def test_the_sent_log_shows_exactly_what_was_sent(enforra, run, monkeypatch, tmp_path, way):
    file = tmp_path / "sent.jsonl"
    if way == "environment":
        monkeypatch.setenv("ENFORRA_SENT_LOG", str(file))
    enforra.rules["send_email"] = approval("pending", "approved")
    guard = Guard("a", **({"sent_log": file} if way == "argument" else {}))
    guard.register([{"name": "send_email"}])
    run(guard, {"title": "Grüße 😀", "body": MARKER})
    log = lines(file)
    assert [(line["method"], line["path"], line["body"] or {}) for line in log] == enforra.requests
    assert [line["path"].rsplit("/", 1)[-1] for line in log] == ["register", "decide", "status", "status", "claim", "result"]
    assert all(set(line) == {"time", "method", "path", "body"} and re.fullmatch(r"20\d\d-\d\d-\d\dT[\d:]{8}Z", line["time"]) for line in log)
    everything = file.read_text(encoding="utf-8")
    assert MARKER not in everything and API_KEY not in everything and "uthorization" not in everything
    if os.name == "posix":
        assert stat.S_IMODE(file.stat().st_mode) == 0o600
    run(guard, {})
    assert len(lines(file)) == len(enforra.requests)  # it goes on in the same file


def test_a_sent_log_in_the_home_folder(enforra, monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    ask(enforra, {}, sent_log="~/sent.jsonl")
    assert len(lines(tmp_path / "sent.jsonl")) == 1


def test_a_sent_log_that_cannot_be_written_is_told_once(enforra, run, tmp_path, caplog):
    for _ in range(3):
        assert run(Guard("a", sent_log=tmp_path / "no folder" / "sent.jsonl"), {"amount": 7}) == {"amount": 7}
    [record] = caplog.records
    assert record.getMessage().startswith(f"What is sent to Enforra cannot be written to {tmp_path}")


def test_many_calls_at_once_write_whole_lines(enforra, tmp_path):
    guard = Guard("a", sent_log=tmp_path / "sent.jsonl")

    async def main() -> None:
        await asyncio.gather(*(guard.arun("look_up", {"n": n, "command": "x" * 20_000}, lambda args: 1) for n in range(40)))

    asyncio.run(main())
    assert sorted(line["body"]["args_summary"]["n"] for line in lines(tmp_path / "sent.jsonl")) == list(range(40))
