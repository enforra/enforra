"""What the audit log hides, the same as in the Node package. The cases are in packages/test-vectors."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from enum import Enum
from pathlib import Path, PurePosixPath
from typing import Any
from uuid import UUID

import pytest

from enforra.audit import redact_payload
from enforra.redaction import REDACTED_VALUE, redact_error_message

VECTORS = json.loads(
    (Path(__file__).parents[2] / "test-vectors" / "redaction.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("key", VECTORS["keys"]["hidden"])
def test_hides_the_field(key: str) -> None:
    assert redact_payload({"nested": [{key: "value", "other": 1}]}) == {
        "nested": [{key: REDACTED_VALUE, "other": 1}]
    }


@pytest.mark.parametrize("key", VECTORS["keys"]["shown"])
def test_shows_the_field(key: str) -> None:
    assert redact_payload({key: "value"}) == {key: "value"}


@pytest.mark.parametrize(("text", "expected"), VECTORS["errorTexts"])
def test_hides_secrets_in_an_error_message(text: str, expected: str) -> None:
    assert redact_error_message(text) == expected
    assert redact_error_message(expected) == expected  # a second time changes nothing


@pytest.mark.parametrize(("text", "expected"), VECTORS["values"])
def test_hides_secrets_in_the_text_of_an_argument(text: str, expected: str) -> None:
    assert redact_payload({"text": text}) == {"text": expected}


class Color(Enum):
    RED = "red"


@dataclass
class Customer:
    name: str
    api_key: str


class Unknown:
    def __repr__(self) -> str:
        return "Unknown(password=hunter2)"


def test_writes_values_that_json_does_not_know() -> None:
    values: dict[Any, Any] = {
        "at": datetime(2026, 12, 31, 10, 0, tzinfo=timezone.utc),
        "day": date(2026, 12, 31),
        "amount": Decimal("10.50"),
        "id": UUID(int=1),
        "path": PurePosixPath("/tmp/x"),
        "color": Color.RED,
        "customer": Customer("Dana", "k"),
        "set": {"x"},
        "bytes": b"abc",
        "nan": float("nan"),
        "error": ValueError("password=hunter2"),
        "unknown": Unknown(),
        1: "a number as a name",
    }
    found = redact_payload(values)

    assert found == {
        "at": "2026-12-31T10:00:00+00:00",
        "day": "2026-12-31",
        "amount": "10.50",
        "id": "00000000-0000-0000-0000-000000000001",
        "path": "/tmp/x",
        "color": "red",
        "customer": {"name": "Dana", "api_key": REDACTED_VALUE},
        "set": ["x"],
        "bytes": "[3 bytes]",
        "nan": None,
        "error": {"name": "ValueError", "message": f"password={REDACTED_VALUE}"},
        "unknown": "[Unknown]",
        "1": "a number as a name",
    }
    json.dumps(found, allow_nan=False)


def test_does_not_follow_an_object_that_contains_itself() -> None:
    shared = {"a": 1}
    loop: dict[str, Any] = {"first": shared, "second": shared}
    loop["self"] = loop
    assert redact_payload(loop) == {"first": {"a": 1}, "second": {"a": 1}, "self": "[Circular]"}


def test_stops_at_a_hundred_objects_in_each_other() -> None:
    deep: Any = "end"
    for _ in range(5_000):
        deep = {"deep": deep}
    assert "[Too deep]" in json.dumps(redact_payload(deep))


def test_takes_no_longer_for_a_text_that_was_made_to_be_slow() -> None:
    started = time.process_time()
    redact_error_message("a-" * 100_000)
    redact_error_message("token" + "0" * 100_000)
    redact_error_message("-----BEGIN PRIVATE KEY-----" * 5_000)
    for text in ["eyJ", "eyJ-", "sk-", 'password=\\"', 'password="\\\\', "token:"]:
        redact_payload({"text": text * (150_000 // len(text))})
        redact_error_message(text * (150_000 // len(text)))
    # About a second is usual, and a slow computer needs two or three.
    # A pattern that looks at the same text again and again needs minutes.
    assert time.process_time() - started < 15
