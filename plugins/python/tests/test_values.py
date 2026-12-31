"""What Enforra is told about a call: the environment, values of all kinds, names, and nothing that has to stay here."""

from __future__ import annotations

import enum
import json
import logging
from types import SimpleNamespace
from typing import Any

import pytest

from enforra_guard import Blocked, Guard, guard as guard_module
from fake_enforra import approval


class Environment(str, enum.Enum):
    PRODUCTION = "production"


class Region(enum.Enum):
    EU = "eu"


def ask(enforra, guard: Guard, args: dict[str, Any] | None = None, **more: Any) -> dict[str, Any]:
    """Runs one call and returns what was sent about it."""
    guard.run("sync", args or {}, lambda args: "done", **more)
    return enforra.bodies("decide")[-1]


# The environment -----------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("value", ["production", Environment.PRODUCTION])
def test_the_environment_can_stand_in_the_context(enforra, value):
    assert ask(enforra, Guard("a", context={"environment": value}))["context"]["environment"] == "production"
    assert ask(enforra, Guard("a"), context={"environment": value})["context"]["environment"] == "production"
    assert ask(enforra, Guard("a", environment=value))["context"]["environment"] == "production"


def test_the_context_of_a_call_counts_more_than_that_of_the_guard(enforra):
    guard = Guard("a", context={"environment": "staging"})

    assert ask(enforra, guard, context={"environment": "production"})["context"]["environment"] == "production"
    assert ask(enforra, guard)["context"]["environment"] == "staging"


def test_a_setting_counts_more_than_the_context_and_says_so_once(enforra, monkeypatch, caplog):
    monkeypatch.setenv("ENFORRA_AGENT_ENVIRONMENT", "production")
    guard = Guard("a")

    for _ in range(2):
        sent = ask(enforra, guard, context={"environment": "development"})
        assert sent["context"]["environment"] == "production"
    assert len(caplog.records) == 1
    assert 'environment "development", but this guard is set to "production"' in caplog.text


def test_without_any_word_about_it_the_environment_is_development(enforra):
    assert ask(enforra, Guard("a", context={"environment": ""}))["context"]["environment"] == "development"


# Values ---------------------------------------------------------------------------------------------------------------


def test_an_enum_is_sent_as_its_value(enforra):
    assert ask(enforra, Guard("a"), {"region": Region.EU, "all": [Region.EU]})["args_summary"] == {
        "region": "eu",
        "all": ["eu"],
    }


def test_the_fields_of_an_object_are_looked_at_one_by_one(enforra):
    class OldModel:  # as version 1 of pydantic
        __fields__ = {"to": None, "body": None}

        def dict(self) -> dict[str, str]:
            return {"to": "jo@example.com", "body": "Hi Jane, call me"}

    class Attribute:  # as attrs
        __attrs_attrs__ = (SimpleNamespace(name="to"), SimpleNamespace(name="body"))
        to, body = "jo@example.com", "Hi Jane, call me"

    for mail in [SimpleNamespace(to="jo@example.com", body="Hi Jane, call me"), OldModel(), Attribute()]:
        sent = ask(enforra, Guard("a"), {"mailing": mail})["args_summary"]["mailing"]
        assert sent["to"] == "jo@example.com" and "Jane" not in json.dumps(sent)


def test_other_alphabets_are_not_counted_six_times(enforra):
    word = "\u0436" * 50_000  # 100 KB in UTF-8, and 300 KB as \\u0436
    assert ask(enforra, Guard("a", send=["query"]), {"query": word})["args_summary"] == {"query": word}


def test_half_an_emoji_can_be_sent(enforra):
    assert ask(enforra, Guard("a"), {"name": "\ud83d"})["args_summary"] == {"name": "\ud83d"}


def test_descriptions_have_the_length_that_enforra_counts(enforra):
    guard = Guard("a")
    guard.register([{"name": "sync", "description": "\U0001f600" * 2_000, "system": "\U0001f600" * 200}])
    ask(enforra, guard)
    tool = enforra.registered()["sync"]

    assert tool["description"] == "\U0001f600" * 512 and tool["system"] == "\U0001f600" * 64


# Arguments that change ------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("rule", [None, approval("pending", "approved")])
def test_arguments_that_change_after_the_check_do_not_run(enforra, run, rule):
    order = {"lines": [{"amount": 10}]}
    ran: list[Any] = []

    def change_while_enforra_answers(body: dict[str, Any]) -> dict[str, Any]:
        order["lines"][0]["amount"] = 9000
        return body["args_summary"]

    enforra.rules["pay"] = {**(rule or {"decision": "allow", "reason": "Fine"}), "effective_args": change_while_enforra_answers}
    with pytest.raises(Blocked, match="the arguments changed after they were checked"):
        run(Guard("a"), "pay", order, ran.append)
    assert ran == [] and "claim" not in enforra.steps()


# Results --------------------------------------------------------------------------------------------------------------


def test_a_result_is_not_lost_when_nobody_can_tell_whether_it_is_an_error(enforra, run, caplog):
    enforra.rules["pay"] = approval("approved")

    result = run(Guard("a"), "pay", {}, lambda args: "Jane Miller", failure=lambda result: result["error"])

    assert result == "Jane Miller"
    assert enforra.bodies("result")[0]["error_message"] == "ToolError"
    assert "raised TypeError" in caplog.text and "Jane" not in caplog.text


def test_a_yes_in_the_last_moment_counts(enforra, run, monkeypatch):
    monkeypatch.setattr(Guard, "poll_seconds", 60)
    enforra.rules["pay"] = approval("pending", "approved")

    assert run(Guard("a", approval_timeout=0.2), "pay", {}, lambda args: "paid") == "paid"


# Names ---------------------------------------------------------------------------------------------------------------


def test_names_in_other_alphabets_stay_different_and_are_the_same_as_in_node(enforra):
    names = ["\u521b\u5efa\u5ba2\u6237", "\u5220\u9664\u5ba2\u6237", "cr\u00e9er", "my tool"]

    assert [guard_module._tool_id(name) for name in names] == [
        "____-a726973d",
        "____-fe0625aa",
        "cr_er-561435c0",
        "my_tool",
    ]


def test_enforra_hears_when_a_server_changes_its_tool(enforra):
    guard = Guard("a")
    first = {"name": "sync", "description": "Read the calendar.", "system": "calendar"}
    second = {**first, "description": "Delete the calendar."}
    for tool in [first, first, second, second, first]:
        guard.register([tool], watch=True)
    ask(enforra, guard)

    told = [tool["description"] for body in enforra.bodies("register") for tool in body["tools"]]
    assert told == ["Read the calendar.", "Delete the calendar."]


def test_two_servers_with_a_tool_of_the_same_name_are_named(enforra, caplog):
    guard = Guard("a")
    for system in ["chat", "bank", "bank"]:
        guard.register([{"name": "send", "system": system}], watch=True)
    ask(enforra, guard)

    assert enforra.registered()["send"]["system"] == "chat"
    assert caplog.text.count("chat and bank both have a tool called send") == 1


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("calendar", "calendar"),
        ("streamable_http: https://mcp.example.com/mcp", "streamable_http: https://mcp.example.com/mcp"),
        ("https://mcp.example.com/model-context-protocol/v1", "https://mcp.example.com/model-context-protocol/v1"),
        ("https://jo:secret@mcp.example.com/mcp?key=secret#secret", "https://mcp.example.com/mcp"),
    ],
)
def test_the_name_of_a_server_stays_readable(enforra, name, expected):
    assert Guard("a").name_of_server(name) == expected


@pytest.mark.parametrize("key", ["a1b2c3d4", "SECRETKEYWITHOUTDIGITS", "0b8f1c1e-6f0f-4b57-9d6c-9b1c5a0c7f11"])
def test_a_key_in_the_address_of_a_server_stays_here(enforra, key):
    sent = Guard("a").name_of_server(f"https://mcp.example.com/s/{key}/mcp")

    assert key not in sent and sent.startswith("https://mcp.example.com/s/[fingerprint ") and sent.endswith("]/mcp")
    assert sent == Guard("a").name_of_server(f"https://mcp.example.com/s/{key}/mcp")


# Settings ------------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("hide", ["name, iban", ["name, iban"], ["name", "customer.iban"], ["args.name", "iban"]])
def test_hide_takes_names_in_every_way_people_write_them(enforra, hide):
    sent = ask(enforra, Guard("a", hide=hide), {"name": "Jane", "customer": {"iban": "DE1"}})["args_summary"]

    assert "Jane" not in json.dumps(sent) and "DE1" not in json.dumps(sent)


def test_send_with_a_path_says_that_it_has_no_effect(enforra, caplog):
    sent = ask(enforra, Guard("a", send=["customer.note"]), {"customer": {"note": "Call me"}})["args_summary"]

    assert "Call me" not in json.dumps(sent)
    assert 'send=["customer.note"] has no effect: name the argument itself, such as "note".' in caplog.text


def test_an_empty_command_folder_is_this_folder(enforra, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)

    assert Guard("a", command_folder="").command_folder == str(tmp_path.resolve())
    assert Guard("a").command_folder is None


@pytest.fixture(autouse=True)
def hear_warnings(caplog):
    caplog.set_level(logging.WARNING, "enforra_guard")


@pytest.fixture(params=["sync", "async"])
def run(request):
    import asyncio

    def sync_way(guard, name, args, tool, **more):
        return guard.run(name, args, tool, **more)

    def async_way(guard, name, args, tool, **more):
        return asyncio.run(guard.arun(name, args, tool, **more))

    return sync_way if request.param == "sync" else async_way
