"""What is found out about the request behind a call. The same examples hold for the Node.js package."""

from __future__ import annotations

import json
import random
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest

from enforra_guard.request import request_facts

CASES = json.loads((Path(__file__).parents[2] / "test-vectors" / "request.json").read_text())["cases"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_facts(case: dict[str, Any]) -> None:
    assert request_facts(case["args"], case["asked"], [tuple(one) for one in case["answers"]], case.get("tool", "")) == case["facts"]


def test_a_long_conversation_takes_no_time() -> None:
    answers = [("search", f"{turn} " + "12 " * 20_000) for turn in range(200)]
    began = time.monotonic()
    request_facts({"id": "12 1", "ids": [f"missing-{turn}" for turn in range(300)]}, ["x" * 1_000_000], answers)
    assert time.monotonic() - began < 6


def test_an_address_that_was_made_to_be_slow_takes_no_time() -> None:
    dots, parts = "." * 120_000, "a." * 60_000
    urls = [f"https://{dots}x", f"www.{dots}x", f"https://{parts}", f"{parts}1", "https://" + "@" * 120_000, "https://" * 15_000]
    urls += ["ftp:" + "\\" * 120_000, "ftp:" + "/\\" * 60_000, "1." + "0" * 120_000, "1.0" * 40_000]
    urls += ["https:" + "/" * 120_000, "https://a" + '"' * 120_000 + "b", "@a.b" * 30_000 + "/", "a@" * 60_000 + "a.bc/x"]
    urls += ['"' + " " * 120_000, "https://a:" + "1" * 120_000 + "b", "_" * 120_000]
    began = time.monotonic()
    request_facts({"urls": urls}, ["Open the page"], [("read_email", "x")])
    assert time.monotonic() - began < 6


def test_a_site_is_only_known_when_the_address_leads_there_however_it_is_written() -> None:
    chance = random.Random(20_270_101)
    parts = ["shop.example", "shop.example", "evil.example", ".evil.example", "10.0.0.7", "[2001:db8::1]", "www.", "a", "_", "-", " "]
    parts += [".", "@", "\\", "/", "//", ":", ":80", '"', "'", ",", ";", "?", "#", "%2e", "\t", "\n", "(", ")", "<", ">", "!", "*", " @", "@evil.example"]
    starts = ["https://", "http://", "https:", "https:/", "https:///", "HTTPS://", " https://", "www.", ""]
    known = 0
    for _ in range(40_000):
        url = chance.choice(starts) + "".join(chance.choices(parts, k=chance.randint(1, 5)))
        if not request_facts({"url": url}, ["Look at shop.example"])["known_sites"]:
            continue
        known += 1
        for address in (url, f"https://{url}"):  # some tools put the https:// in front themselves
            try:
                site = re.sub(r"^[^a-z0-9\[]+|[^a-z0-9\]]+$", "", urlsplit(address).hostname or "")
            except ValueError:
                continue
            # What stands in front of it, as in "pay.shop.example", belongs to the same people. Nobody can own a site without a dot.
            if " " in site:
                continue  # no program connects to that
            assert f".{site}".endswith(".shop.example") or "." not in site, (address, site)
    assert known > 500
