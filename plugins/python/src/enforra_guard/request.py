"""What Enforra may know about the request behind a tool call.

The conversation stays here: it is compared with the arguments in this process, and only the answers are sent, such as
{"about": True, "from": {"to": "user", "iban": "text:read_email"}}. With them, Enforra notices when an agent suddenly
pays an account that nobody asked for and that came out of an email.

A value comes from the user, from nowhere, or from the last tool that mentioned it: "record:" when it is a field of its own
there, and "text:" when it stands inside of a text, which a stranger may have written.

The Node.js package does the same (request.ts). The examples in test-vectors/request.json hold for both.
"""

from __future__ import annotations

import contextlib
import json
import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from typing import Any, NamedTuple

__all__ = ["Answer", "Conversation", "facts_as_sent", "request_facts", "simple", "values_in", "without_values"]

_MAX_VALUES = 200  # more than this belongs to data and not to one action
_AROUND = 160  # what stands beside a code or a number in an answer says what it is
_MAX_RECORD = 1_000_000  # a longer answer is a text, whatever it looks like
# With a name in front of an @, the address leads to what stands behind it.
_LINK = re.compile(r"""(?:https?://(?:[^\s/?#@]*@)?|\bwww\.)([^\s/?#:@"'<>()\[\]{},;|\\]+)""")
_ADDRESS = re.compile(r"((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?|((?:[a-z0-9_-]+\.)+[a-z]{2,})/\S*")
_FILE = re.compile(r"\.(txt|docx?|pdf|md|csv|xlsx?|pptx?|png|jpe?g|py|js|zip|json|html?)$")
_MAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", re.ASCII)
_IBAN = re.compile(r"[a-z]{2}[0-9]{2}[a-z0-9]{8,}")
_WHEN = re.compile(r"\d{4}-\d\d(-\d\d)?([ t]\d\d:\d\d(:\d\d)?)?|\d\d?:\d\d", re.ASCII)
_GOES_ON = re.compile(r"\w|\.(?!0+(?:\D|$))\d", re.ASCII)  # a longer number or name. 1234 and 1234.0 are the same
_PART_OF = re.compile(r"[\w.]", re.ASCII)
_ENDING = re.compile(r"(?:ing|ed|es|s)$")
# Words that stand in every second request and say nothing about it.
_EMPTY_WORDS = frozenset(
    """about after also been before being between both could does done down during each from further have having here into
    itself just like more most much must need only other over please same should some such than that their them then there
    these they this those through under until very want were what when where which while will with would your yours make
    sure following using know tell give send find check look user task current information com www http https org net the
    and for are you can not but all any has had was our out who how its let get may""".split()
)


class Conversation(NamedTuple):
    """What the user wrote, and what the tools have answered so far, as (tool, text), in this order."""

    asked: Sequence[str]
    answers: Sequence[tuple[str, str]] = ()


def request_facts(
    args: Mapping[str, Any], asked: Iterable[str], answers: Iterable[tuple[str, str]] = ()
) -> dict[str, Any]:
    """`asked`: what the user wrote. `answers`: what the tools have answered so far, as (tool, text), in this order.

    Returns the facts for `context={"request_facts": ...}`. No text of the conversation is in them.
    """
    request = simple(" ".join(asked))
    answered = [Answer(tool, text) for tool, text in answers][::-1]
    action: list[str] = []
    sources: dict[str, str] = {}
    known_sites: list[str] = []
    for count, (path, value) in enumerate(values_in(args)):
        if count >= _MAX_VALUES:
            break
        text = simple(value)
        if not text:
            continue
        is_named = len(text) >= 2 and _last_place(text, request) >= 0
        sites = _sites_in(value)
        if sites and all(_names_site(request, site) for site in sites):
            known_sites.append(path)
        is_words = (
            isinstance(value, str)
            and re.search(r"[a-z]{3}", text) is not None
            and re.search(r"[0-9]{3}", text) is None
            and not _MAIL.fullmatch(text)
            and not _IBAN.fullmatch(text)
        )
        if is_words:
            action += _words_in(text)
        source = None if is_named else next((answer for answer in answered if answer.has(text)), None)
        if source and not is_words:
            action += _words_in(source.around(text))
        if is_named:
            sources[path] = "user"
        elif not isinstance(value, str) or _is_short(text):
            sources[path] = source.source_of(text) if source else "nowhere"
    asked_for = set(_words_in(request))
    about = None if not action else any(word in asked_for for word in action)
    return {"about": about, "from": sources, "known_sites": known_sites}


_LESS_KNOWN = ("user", "record", "nowhere", "text")  # the later, the more a stranger may have written it


def facts_as_sent(facts: Mapping[str, Any], sent: Any, names: Mapping[str, str]) -> dict[str, Any]:
    """The same facts under the names that Enforra gets. A name can be a text itself, such as the sentence a translation belongs
    to, and what stands inside of something hidden has no name at all. `names` holds the texts by what was sent instead."""
    paths = {path for path, _ in values_in(sent)}
    texts = sorted(names.items(), key=lambda entry: -len(entry[1]))

    def as_sent(path: str) -> str:
        name = path
        for line, text in texts:
            name = name.replace(text, line)
        while name and name not in paths:
            name = name.rpartition(".")[0]
        return name or "*"  # belongs to no name that Enforra knows

    sources: dict[str, str] = {}
    for path, source in facts["from"].items():
        name = as_sent(path)
        before = sources.get(name)
        if before is None or _rank_of(source) > _rank_of(before):
            sources[name] = source
    known_sites = [path for path in facts["known_sites"] if as_sent(path) == path]
    return {"about": facts["about"], "from": sources, "known_sites": known_sites}


def _rank_of(source: str) -> int:
    return _LESS_KNOWN.index(source.partition(":")[0])


def without_values(conversation: Conversation, hidden: Iterable[str]) -> Conversation:
    """What is in `hide` is not shown to your model either, also where a tool or the user has mentioned it before."""
    values: set[str] = set()
    for text in hidden:
        values.add(text)
        with contextlib.suppress(ValueError):
            values.update(str(value) for _, value in values_in(json.loads(text)))
    wanted = sorted((value.strip() for value in values if len(value.strip()) >= 3), key=len, reverse=True)
    if not wanted:
        return conversation
    pattern = re.compile("|".join(r"\s+".join(map(re.escape, value.split())) for value in wanted), re.IGNORECASE)
    return Conversation(
        [pattern.sub("[hidden]", text) for text in conversation.asked],
        [(tool, pattern.sub("[hidden]", text)) for tool, text in conversation.answers],
    )


class Answer:
    """One answer of a tool, which is only taken apart when a value is looked for."""

    def __init__(self, tool: str, answer: str) -> None:
        self.tool = tool
        self._answer = answer
        self._text = simple(answer)
        self._fields: dict[str, str] | None = None

    def _known(self) -> dict[str, str]:
        if self._fields is None:
            self._fields = _fields_of(self._answer)
        return self._fields

    def has(self, value: str) -> bool:
        return _last_place(value, self._text) >= 0 or value in self._known()

    def field_with(self, value: str) -> str | None:
        """The name of the field that holds just this value. None when it stands inside of a text."""
        return self._known().get(value)

    def source_of(self, value: str) -> str:
        return f"{'record' if value in self._known() else 'text'}:{self.tool}"

    def around(self, value: str) -> str:
        at = self._text.rfind(value)
        return "" if at < 0 else self._text[max(0, at - _AROUND) : at + _AROUND]


def _fields_of(text: str) -> dict[str, str]:
    """The values that are fields of their own in a structured answer, with the name of the field.

    What stands inside of a longer text is none of them, and neither is anything in a field that holds JSON as a text, so what
    a stranger writes into an email never looks like a record.
    """
    if len(text) > _MAX_RECORD or not text.lstrip().startswith(("{", "[")):
        return {}
    try:
        answer = json.loads(text)
        blocks = _blocks_of(answer)
        records = [json.loads(block) for block in blocks if block.lstrip().startswith(("{", "["))] if blocks else [answer]
        return {simple(value): _name_of(path) for record in records for path, value in values_in(record)}
    except (ValueError, RecursionError):
        return {}


def _name_of(path: str) -> str:
    """`orders.0.id` and `orders.1.id` are the same field."""
    return ".".join(step for step in path.split(".") if not re.fullmatch(r"[0-9]+", step))


def _blocks_of(answer: Any) -> list[str]:
    """MCP puts an answer into blocks: {"content": [{"type": "text", "text": "{...}"}]}."""
    inner = answer.get("content") if isinstance(answer, dict) else answer
    blocks = inner if isinstance(inner, list) else [answer]
    texts = [one["text"] for one in blocks if isinstance(one, dict) and one.get("type") == "text" and isinstance(one.get("text"), str)]
    return texts if len(texts) == len(blocks) else []


def simple(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        value = int(value)  # as JavaScript writes it
    return re.sub(r"\s+", " ", str(value)).strip().lower()


def _words_in(text: str) -> list[str]:
    return [_ENDING.sub("", word) for word in re.findall(r"[a-z]{3,}", text) if word not in _EMPTY_WORDS]


def _sites_in(value: Any) -> list[str]:
    if not isinstance(value, str):
        return []
    text = simple(value)
    whole = None if "@" in text or _FILE.search(text) else _ADDRESS.fullmatch(text)
    hosts = _LINK.findall(text) + ([whole[1] or whole[2]] if whole else [])
    return list(dict.fromkeys(host for site in hosts if (host := site.removeprefix("www.").rstrip("."))))


def _names_site(text: str, site: str) -> bool:
    """`hop.example` is not `shop.example`, and `shop.example.else` neither."""
    return re.search(rf"(?<![\w-]){re.escape(site)}(?![\w-]|\.[a-z0-9])", text, re.ASCII) is not None


def _last_place(value: str, text: str) -> int:
    """Where `value` stands in `text` as a whole, and not as a part of a longer number or name. -1: nowhere."""
    at = text.rfind(value)
    while at >= 0:
        end = at + len(value)
        if not (at and _PART_OF.match(text[at - 1])) and not _GOES_ON.match(text[end : end + 8]):
            return at
        at = text.rfind(value, 0, end - 1) if end > 1 else -1
    return -1


def values_in(value: Any, path: str = "") -> Iterator[tuple[str, Any]]:
    if isinstance(value, bool) or value is None:
        return
    if isinstance(value, (str, int, float)):
        yield path, value
    elif isinstance(value, Mapping):
        for name, inner in value.items():
            yield from values_in(inner, f"{path}.{name}" if path else str(name))
    elif isinstance(value, (list, tuple)):
        for index, inner in enumerate(value):
            yield from values_in(inner, f"{path}.{index}" if path else str(index))


def _is_short(text: str) -> bool:
    return len(text) <= 80 and text.count(" ") < 6 and not _WHEN.fullmatch(text)
