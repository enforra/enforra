"""What is found out about the request behind a call. The same examples hold for the Node.js package."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import pytest

from enforra_guard.request import request_facts

CASES = json.loads((Path(__file__).parents[2] / "test-vectors" / "request.json").read_text())["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_facts(case: dict[str, Any]) -> None:
    assert request_facts(case["args"], case["asked"], [tuple(one) for one in case["answers"]]) == case["facts"]


def test_a_long_conversation_takes_no_time() -> None:
    answers = [("search", f"{turn} " + "12 " * 20_000) for turn in range(200)]
    began = time.monotonic()
    request_facts({"id": "12 1", "ids": [f"missing-{turn}" for turn in range(300)]}, ["x" * 1_000_000], answers)
    assert time.monotonic() - began < 6
