"""What the audit log gets of the arguments and the context of a call: plain JSON values without secrets.

packages/local-audit/src/redaction.ts has the same lists for the Node package, and both are tested with packages/test-vectors."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Set
from dataclasses import fields, is_dataclass
from datetime import date, time
from decimal import Decimal
from enum import Enum
from pathlib import PurePath
from typing import Any
from uuid import UUID

REDACTED_VALUE = "[REDACTED]"

# Deeper than this, nothing is written. No real tool call nests so far, and an endless one must not stop the log.
_MAX_DEPTH = 100

# Compared in lower case and without "-", "_" and spaces, so "API-Key", "api_key" and "apiKey" are the same.
_SENSITIVE_FRAGMENTS = (
    "token",
    "secret",
    "password",
    "passwd",
    "passphrase",
    "apikey",
    "authorization",
    "privatekey",
    "credential",
    "cookie",
)
_SENSITIVE_KEYS = frozenset({"pass", "pwd"})

# Texts that are a secret wherever they stand, by the way they look.
# With re.ASCII, `\s` leaves out the special spaces that a text copied from a web page can have. In Node.js, it has them.
_SPACE = r"[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
_SECRET_SHAPES = tuple(
    re.compile(pattern, flags | re.ASCII)
    for pattern, flags in (
        (r"-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|\Z)", 0),
        (rf"\bBearer{_SPACE}+[-._~+/A-Za-z0-9]{{16,}}=*", re.IGNORECASE),
        (r"\b(?:sk|rk|whsec)[-_](?=[a-z_-]{0,100}[A-Z0-9])[A-Za-z0-9_-]{16,}", 0),  # "sk-learn-extra-model" has no digit
        (
            r"\b(?:gh[opsur]_|github_pat_|gl(?:pat|dt|rt|cbt|ptt|ft|imt|agent|soat|ffct)-)"
            r"[A-Za-z0-9_-]{16,}",
            0,
        ),
        (r"\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}", 0),
        (r"\bGOCSPX-[A-Za-z0-9_-]{20,}", 0),
        (r"\bya29\.[A-Za-z0-9_-]{20,}", 0),
        (r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b", 0),
        (r"\bAIza[A-Za-z0-9_-]{30,}", 0),
        # Not `\b`: in "archive_npm_...", the key begins right after a "_".
        (r"(?<![A-Za-z0-9])(?:npm_|hf_|ntn_|lin_api_|pplx-)[A-Za-z0-9]{16,}", 0),  # "npm_config_user_agent" has a "_" too early
        (r"(?<![A-Za-z0-9])(?:shp(?:at|ca|pa|ss)_|do[opr]_v1_|dapi)[A-Fa-f0-9]{16,}", 0),
        (r"(?<![A-Za-z0-9])(?:pypi-AgE|glsa_|hv[bsr]\.)[A-Za-z0-9_-]{16,}", 0),
        (r"(?<![A-Za-z0-9])glc_[A-Za-z0-9+/]{16,}=*", 0),
        (r"(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}", 0),
        # Whoever knows the address can write into the channel.
        (r"\bhttps://hooks\.slack(?:-gov)?\.com/[A-Za-z0-9_/-]+", re.IGNORECASE),
        # Only at the start of a word. With a new try at each "eyJ-", a long text would take minutes.
        (r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*", 0),
    )
)
_URL_CREDENTIALS = re.compile(
    r"\b([a-z][a-z0-9+.-]{0,20}://)[^\s/@:?#]*:[^\s/@?#]+@", re.IGNORECASE | re.ASCII
)

# In an error message, a name such as "password" is enough to hide what follows it: a text in quotes, also in JSON that
# stands inside of a text, or everything up to the next space.
_SECRET_NAME = (
    r"\b[\w-]{0,40}(?:token|api[-_]?key|authorization|password|passwd|passphrase|pwd|secret|private[-_]?key|credentials?)"
    r"(?:[-_]?(?:access|key|id|value|hash|[0-9]{1,6})){0,3}"
)
_SCHEME = rf"(?:(?:Bearer|Basic|Digest|Token|ApiKey|Api-Key|Key|OAuth|Negotiate){_SPACE}+)?"
_AFTER_QUOTES = r"""[^\s&,;:}\]"'\\]*"""  # password="a"b
_SECRET_VALUE = "|".join(
    (
        r"\[REDACTED\]",  # so that a second time changes nothing
        r'\\+"[\s\S]*?\\+"' + _AFTER_QUOTES,
        r'"(?:\\.|[^"\\])*"' + _AFTER_QUOTES,
        r"'(?:\\.|[^'\\])*'" + _AFTER_QUOTES,
        r"[^\s&]+",
    )
)
_NAMED_SECRET = re.compile(
    rf"({_SECRET_NAME}\\*[\"']?\s*[=:]\s*){_SCHEME}(?:{_SECRET_VALUE})", re.IGNORECASE | re.ASCII
)
_COOKIES = re.compile(r"(\b(?:set-)?cookie[\"']?\s*:\s*)[^\r\n]+", re.IGNORECASE | re.ASCII)
_LOOSE_ERROR_SHAPES = (
    re.compile(rf"\bBearer{_SPACE}+[-._~+/A-Za-z0-9]+=*", re.IGNORECASE | re.ASCII),
    re.compile(r"\bsk[-_][A-Za-z0-9_=-]+", re.ASCII),
)


def redact_payload(value: Any) -> Any:
    return _redact(value, ())


def redact_error_message(message: str) -> str:
    text = _COOKIES.sub(rf"\1{REDACTED_VALUE}", _redact_secret_shapes(message))
    text = _NAMED_SECRET.sub(rf"\1{REDACTED_VALUE}", text)
    for shape in _LOOSE_ERROR_SHAPES:
        text = shape.sub(REDACTED_VALUE, text)
    return text


def _redact_secret_shapes(text: str) -> str:
    for shape in _SECRET_SHAPES:
        text = shape.sub(REDACTED_VALUE, text)
    return _URL_CREDENTIALS.sub(rf"\1{REDACTED_VALUE}@", text)


def _redact(value: Any, parents: tuple[int, ...]) -> Any:
    """`parents` are the objects around this value, so that one that contains itself is noticed."""
    if isinstance(value, Enum):
        value = value.value
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None  # JSON knows no NaN
    if isinstance(value, str):
        return _redact_secret_shapes(value)
    if isinstance(value, (date, time)):  # a datetime is a date
        return value.isoformat()
    if isinstance(value, (Decimal, UUID, PurePath)):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return f"[{len(value)} bytes]"
    if isinstance(value, BaseException):
        return {"name": type(value).__name__, "message": redact_error_message(str(value))}

    if id(value) in parents:
        return "[Circular]"
    if len(parents) >= _MAX_DEPTH:
        return "[Too deep]"
    parents = (*parents, id(value))

    if isinstance(value, Mapping):
        return {
            str(key): REDACTED_VALUE if _should_redact_key(str(key)) else _redact(nested, parents)
            for key, nested in value.items()
        }
    if isinstance(value, (list, tuple, Set)):
        return [_redact(item, parents) for item in value]
    if is_dataclass(value) and not isinstance(value, type):
        return _redact({field.name: getattr(value, field.name) for field in fields(value)}, parents)
    # Nobody knows what is in it, and its text could contain a secret.
    return f"[{type(value).__name__}]"


def _should_redact_key(key: str) -> bool:
    normalized = re.sub(r"[-_\s]", "", key).lower()
    return normalized in _SENSITIVE_KEYS or any(
        fragment in normalized for fragment in _SENSITIVE_FRAGMENTS
    )
