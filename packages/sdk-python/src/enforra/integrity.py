"""The hash chain of the audit log: every event holds the hash of the one before it, so a later change shows.

packages/local-audit/src/index.ts does the same for the Node package, and each side can check the logs of the other. So
the hash is made of the text that JSON.stringify writes there, and not of what json.dumps writes here."""

from __future__ import annotations

import hashlib
import json
import math
import os
import threading
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any, BinaryIO, TypeGuard

__all__ = ["AuditVerificationResult", "append_to_hash_chain", "verify_audit_log"]

# JavaScript has no other numbers than float, and these know every whole number only up to here.
_MAX_EXACT = 2**53
_TAIL_BYTES = 64 * 1024
# The names that JavaScript puts before all others in an object, and sorts as numbers.
_MAX_ARRAY_INDEX = 2**32 - 2

_ESCAPED = {code: f"\\u{code:04x}" for code in (*range(0x20), *range(0xD800, 0xE000))} | {
    ord('"'): '\\"',
    ord("\\"): "\\\\",
    ord("\b"): "\\b",
    ord("\f"): "\\f",
    ord("\n"): "\\n",
    ord("\r"): "\\r",
    ord("\t"): "\\t",
}


@dataclass(frozen=True)
class AuditVerificationResult:
    valid: bool
    # With a fault, the events before it.
    events_checked: int
    first_invalid_line: int | None = None
    reason: str | None = None


_locks: dict[str, threading.Lock] = {}
_locks_lock = threading.Lock()


def append_to_hash_chain(path: Path, event: dict[str, Any]) -> None:
    """Adds the event and its `integrity` to the end of the log. Raises a `ValueError` when the log is no whole chain."""
    with _lock_for(path), path.open("a+b") as file:
        last_line, ends_with_a_line_break = _read_last_line(file)
        integrity = {"algorithm": "sha256", "version": 2, "previousHash": _hash_of(last_line, path)}
        # The hash is about what stands in the file later, and not about the objects in memory.
        written = _parse(json.dumps(_with_large_integers_as_texts({**event, "integrity": integrity})))
        written["integrity"]["hash"] = _compute_hash(written)
        line = json.dumps(written, separators=(",", ":")) + "\n"
        file.write(("" if ends_with_a_line_break else "\n").encode() + line.encode())


def verify_audit_log(path: str | Path) -> AuditVerificationResult:
    """Says whether somebody has changed a log that was written with `audit_integrity="hash_chain"`.

    Events that are missing at the end do not show: what is left is still a whole chain."""
    try:
        text = Path(path).read_bytes().decode("utf-8", "replace")
    except OSError as error:
        return AuditVerificationResult(False, 0, reason=str(error))

    # Not `splitlines`, which also splits at characters that stand inside of a text.
    lines = [line for line in text.split("\n") if line.strip(" \t\r")]
    if not lines:
        return AuditVerificationResult(False, 0, reason="audit log is empty")

    previous_hash: str | None = None
    for index, line in enumerate(lines):
        if problem := _problem_of(line, previous_hash):
            return AuditVerificationResult(False, index, index + 1, problem)
        previous_hash = _parse(line)["integrity"]["hash"]
    return AuditVerificationResult(True, len(lines))


def _problem_of(line: str, previous_hash: str | None) -> str | None:
    try:
        return _find_problem(line, previous_hash)
    except RecursionError:  # our own events never get that deep
        return "audit event is nested too deeply"


def _find_problem(line: str, previous_hash: str | None) -> str | None:
    try:
        event = _parse(line)
    except ValueError:
        return "invalid JSON line"
    if not isinstance(event, dict):
        return "audit event is not a JSON object"
    integrity = event.get("integrity")
    if not _is_integrity(integrity):
        return "audit log does not contain integrity metadata"
    if integrity["previousHash"] != previous_hash:
        return "broken hash chain"
    return None if _compute_hash(event) == integrity["hash"] else "audit event hash mismatch"


def _lock_for(path: Path) -> threading.Lock:
    """One for each file, also when two clients write to it, or reach it by two names."""
    with _locks_lock:
        return _locks.setdefault(os.path.realpath(path), threading.Lock())


def _hash_of(last_line: str | None, path: Path) -> str | None:
    if last_line is None:
        return None
    try:
        event = _parse(last_line)
    except (ValueError, RecursionError):
        raise ValueError(
            f"the last line of {path} is not a complete audit event. Move this file away, and a new one begins"
        ) from None
    if not isinstance(event, dict) or not _is_integrity(event.get("integrity")):
        raise ValueError(
            "existing audit log does not contain integrity metadata: use a new file for the hash chain"
        )
    last_hash: str = event["integrity"]["hash"]
    return last_hash


def _read_last_line(file: BinaryIO) -> tuple[str | None, bool]:
    """Reads from the end, so that a long log does not make every tool call slower. None when there is no event yet."""
    size = file.seek(0, os.SEEK_END)
    length = min(_TAIL_BYTES, size)
    while length:
        file.seek(size - length)
        tail = file.read(length)
        event = tail.rstrip(b" \t\r\n")
        start = event.rfind(b"\n") + 1
        if length == size or (event and start):
            return event[start:].decode("utf-8", "replace") or None, tail.endswith(b"\n")
        length = min(length * 2, size)
    return None, True


def _is_integrity(value: Any) -> TypeGuard[dict[str, Any]]:
    return (
        isinstance(value, dict)
        and value.get("algorithm") == "sha256"
        and ("version" not in value or value["version"] == 2)
        and "previousHash" in value
        and isinstance(value["previousHash"], (str, type(None)))
        and isinstance(value.get("hash"), str)
    )


def _compute_hash(event: dict[str, Any]) -> str:
    """Before version 2, every field called `hash` was left out, also in the arguments."""
    integrity = event["integrity"]
    is_old_format = "version" not in integrity
    hashed = {name: integrity[name] for name in ("algorithm", "version", "previousHash") if name in integrity}
    text = _stringify({**event, "integrity": hashed}, is_old_format)
    return hashlib.sha256(text.encode()).hexdigest()


def _with_large_integers_as_texts(value: Any) -> Any:
    """As the Node package writes them. As numbers, a changed last digit would go unnoticed there."""
    if isinstance(value, dict):
        return {name: _with_large_integers_as_texts(item) for name, item in value.items()}
    if isinstance(value, list):
        return [_with_large_integers_as_texts(item) for item in value]
    return str(value) if isinstance(value, int) and abs(value) >= _MAX_EXACT else value


def _parse(line: str) -> Any:
    """Reads the numbers as JavaScript does, and refuses `NaN`, which is no JSON."""
    return json.loads(line, parse_int=_parse_int, parse_constant=_refuse)


def _parse_int(digits: str) -> int | float:
    number = float(digits)
    return int(number) if abs(number) < _MAX_EXACT else number


def _refuse(constant: str) -> Any:
    raise ValueError(f"{constant} is no JSON")


def _stringify(value: Any, is_old_format: bool) -> str:
    """The text that JSON.stringify writes in Node.js for the same value, with sorted names."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return f'"{value.translate(_ESCAPED)}"'
    if isinstance(value, (int, float)):
        return _number(float(value))
    if isinstance(value, list):
        return f"[{','.join(_stringify(item, is_old_format) for item in value)}]"
    names = sorted((name for name in value if not (is_old_format and name == "hash")), key=_place_in_object)
    return f"{{{','.join(f'{_stringify(name, False)}:{_stringify(value[name], is_old_format)}' for name in names)}}}"


def _place_in_object(name: str) -> tuple[int, int, bytes]:
    """Names such as "9" and "10" come first, as numbers. JavaScript sorts the others by their UTF-16 units."""
    if name.isascii() and name.isdigit() and len(name) <= 10 and str(int(name)) == name and int(name) <= _MAX_ARRAY_INDEX:
        return 0, int(name), b""
    return 1, 0, name.encode("utf-16-be", "surrogatepass")


def _number(value: float) -> str:
    if not math.isfinite(value):
        return "null"
    if value == 0:
        return "0"  # also for -0.0
    # Without `normalize`, which rounds to the precision that the program has set for its own decimals.
    _, digits_of, exponent = Decimal(repr(abs(value))).as_tuple()
    digits = "".join(map(str, digits_of)).rstrip("0")
    point = len(digits_of) + int(exponent)  # the value is 0.digits times ten to the power of this
    if 0 < point <= 21:
        text = digits.ljust(point, "0")
        text = text if len(text) == point else f"{text[:point]}.{text[point:]}"
    elif -6 < point <= 0:
        text = f"0.{'0' * -point}{digits}"
    else:
        rest = f".{digits[1:]}" if len(digits) > 1 else ""
        text = f"{digits[0]}{rest}e{point - 1:+d}"
    return text if value > 0 else f"-{text}"
