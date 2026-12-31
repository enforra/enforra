"""Which values of a tool call are texts, and what Enforra gets instead of them.

An email, a message or the content of a file stays in this process. Enforra gets a line in its place, such as
"[text: 412 characters, fingerprint 9f86d081884c7d65]". For each value, the first of these decides:

1. Its name is in `hide`: it stays here.
2. Its name is in `send`: it is sent.
3. Rules have to read it, such as a command, a path or an address: it is sent.
4. Its name says that it is a text, such as "body" or "comment": it stays here.
5. It looks like a text, with more than 120 characters or more than one line: it stays here.
6. Everything else is sent: names, amounts, ids, titles, switches.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import unicodedata
from functools import lru_cache
from typing import Any

# The lists ------------------------------------------------------------------------------------------------------------


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


# Names of texts. The last word of a name decides: "email_body" and "emailBody" are texts like "body".
TEXTS = _words(
    "message messages msg text texts body bodies content contents html markdown subject subjects comment comments note "
    "notes remark remarks description descriptions caption captions transcript transcripts letter letters reply replies "
    "question questions answer answers response responses prompt prompts instruction instructions post posts tweet tweets "
    "sms memo memos feedback review reviews bio article articles excerpt excerpts signature paragraph paragraphs sentence "
    "sentences"
)
# What tools that edit files call a part of one.
PARTS_OF_FILES = _words("old_string new_string old_str new_str lines")

# Rules have to read these, so they are sent however long they are.
READ_BY_RULES = _words(
    "code statement statements href endpoint filename file_name to cc bcc from sender recipient recipients phone phones "
    "attendees invitees members users"
)
# Here the last word of a name decides again: "shell_command", "image_url", "file_paths".
READ_BY_RULES_AS_LAST_WORD = _words(
    "command commands cmd cmds script scripts sql query queries url urls uri uris link links path paths address addresses "
    "id ids"
)
# An address is read by rules too. But some tools call a whole email "email", and that is a text.
EMAILS = _words("email emails mail mails")

# These say nothing, and neither do numbers and languages. So "body_plain", "comment_2" and "description_en" are a body, a
# comment and a description, and "command_line" is a command. In an object, such a name stands for the name of the object:
# body.data, comments.2, description.en.
SAY_NOTHING = (
    "value|values|raw|plain|rendered|data|default|template|line|part|parts|block|blocks|chunk|chunks|item|items|old|new|"
    "short|long|full|original"
)
LANGUAGES = "ar|cs|da|de|en|es|fi|fr|it|ja|ko|nb|nl|pl|pt|ru|sv|tr|uk|zh"
REGIONS = "at|be|br|ca|ch|cn|gb|hk|in|mx|tw|us"  # none that is a language as well

LONGEST_VALUE = 120  # characters


# Is it a text? --------------------------------------------------------------------------------------------------------


@lru_cache(maxsize=1024)
def same_name(name: str) -> str:
    """emailBody, email-body and EMAIL_BODY are one name: email_body."""
    words = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", name)
    return re.sub(r"[\W_]+", "_", words).strip("_").lower() or name


_END_THAT_SAYS_NOTHING = re.compile(
    rf"(?:(?:^|_)(?:{SAY_NOTHING}|(?:{LANGUAGES})(?:_(?:{REGIONS}))?)|(?:^|_|(?<=[a-z]))[0-9]+)+$"
)


@lru_cache(maxsize=1024)
def meaning(name: str) -> str:
    """The name without an end that says nothing. Nothing is left of "en", of "2" and of "$"."""
    return _END_THAT_SAYS_NOTHING.sub("", name) if re.search(r"[^\W\d_]", name) else ""


def last_word(name: str) -> str:
    return name.rsplit("_", 1)[-1]


def _is_named_as_a_text(name: str) -> bool:
    return last_word(meaning(name)) in TEXTS or name in PARTS_OF_FILES


def _looks_like_a_text(value: str) -> bool:
    """Spaces and line breaks around a value and invisible characters do not count, because Enforra ignores them too when
    it compares a value with a rule. With them, an agent could hide the table "customers" from a rule that blocks it."""
    value = "".join(one for one in value if unicodedata.category(one) != "Cf").strip()
    return len(value) > LONGEST_VALUE or re.search(r"[\n\r\u2028\u2029]", value) is not None


def _is_a_text(name: str, value: str) -> bool:
    """Rules 3 to 6."""
    if not value or re.fullmatch(r"https?://\S+", value):
        return False
    if _is_named_as_a_text(name):
        return True
    name = meaning(name)
    if last_word(name) in EMAILS:
        return not _are_addresses(value)
    if name in READ_BY_RULES or last_word(name) in READ_BY_RULES_AS_LAST_WORD:
        return False
    return _looks_like_a_text(value)


def _are_addresses(value: str) -> bool:
    """Each part is an address, perhaps with a name of a few words before it: Jane van der Berg <jane@example.com>."""
    parts = re.split(r"[,;\r\n]+", re.sub(r'"[^"\r\n]*"', "", value))  # "Berg, Jane" <jane@example.com>
    address = re.compile(r"\s*(?:\S+\s+){0,5}<?[^\s@<>]+@[^\s@<>]+>?\s*")
    return all(address.fullmatch(part) or all("@" in word for word in part.split()) for part in parts)


# What is sent instead -------------------------------------------------------------------------------------------------


class Keeper:
    """Goes through the arguments of one call, however deep they are, and keeps the texts.

    `hide` and `send` hold names as same_name() writes them.
    """

    def __init__(self, api_key: str, hide: frozenset[str], send: frozenset[str]) -> None:
        self.kept: list[str] = []
        self.names: dict[str, str] = {}  # names that are texts themselves, by what was sent instead
        self._api_key, self._hide, self._send = api_key, hide, send

    def sent(self, value: Any, name: str = "", wanted: bool = False) -> Any:
        """The value as Enforra gets it. It has to be plain JSON. `wanted` says that it is part of something in `send`."""
        if name in self._hide:
            return self._keep("hidden", value if isinstance(value, str) else to_json(value))
        wanted = wanted or name in self._send
        if isinstance(value, dict):
            return {
                self._key(key, wanted): self.sent(item, self._name_inside(name, key), wanted)
                for key, item in value.items()
            }
        if isinstance(value, list):  # an item has the name of its list
            return [self.sent(item, name, wanted) for item in value]
        if not isinstance(value, str) or (wanted and not self._hide):
            return value
        # A string can hold more arguments as JSON. But the content of a file is a text, also when the file is JSON.
        inner = None if _is_named_as_a_text(name) and not wanted else _from_json(value)
        if inner is not None:
            return to_json(self.sent(inner, name, wanted))
        return self._keep("text", value) if _is_a_text(name, value) and not wanted else value

    def _name_inside(self, name: str, key: str) -> str:
        own = same_name(key) if len(key) <= LONGEST_VALUE else ""
        return own if meaning(own) or own in self._hide | self._send else name

    def _key(self, key: str, wanted: bool) -> str:
        """Even the name of a value can be a text, such as the sentence a translation belongs to."""
        if wanted or not _looks_like_a_text(key):
            return key
        sent = self._keep("text", key)
        self.names[sent] = key
        return sent

    def _keep(self, kind: str, text: str) -> str:
        """With the fingerprint, Enforra can tell two texts apart. Without the API key nobody can guess the text from it."""
        self.kept.append(text)
        return f"[{kind}: {len(text)} characters, fingerprint {fingerprint(self._api_key, text)}]"


def fingerprint(api_key: str, text: str) -> str:
    return hmac.new(api_key.encode(), text.encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()[:16]


def placeholders(value: Any) -> set[str]:
    """Those lines in a value, also when one was cut off."""
    return set(re.findall(r'\[(?:text|hidden): [0-9]+[^\]"]*', to_json(value)))


def to_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _exact(digits: str) -> int | str:
    """A number that others would round goes on as text."""
    return int(digits) if abs(int(digits)) < 2**53 else digits


def _from_json(text: str) -> Any:
    """The object or the list that a string holds, or None. Some models wrap it twice, so it can be a string again."""
    if text.lstrip()[:1] not in ("{", "[", '"'):
        return None
    try:
        value = json.loads(text, parse_int=_exact)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, (dict, list, str)) else None
