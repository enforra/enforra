"""The yes or no about texts, with the examples that the tests of all three plugins read."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from enforra_guard.facts import facts_about

# A package from PyPI comes without them.
VECTORS = Path(__file__).parents[2] / "test-vectors" / "texts.json"
if not VECTORS.exists():
    pytest.skip("The test vectors are in the repository, not in this package.", allow_module_level=True)

NAMES = ("credentials", "secrets", "payment_card", "bank_account", "government_id")


def facts(*found: str) -> dict[str, bool]:
    return {f"contains_{name}": name in found for name in NAMES}


@pytest.mark.parametrize(
    "vector", json.loads(VECTORS.read_text(encoding="utf-8"))["texts"], ids=lambda vector: "".join(vector["text"])[:30]
)
def test_what_is_said_about_a_text(vector):
    found = [vector["contains"]] if vector["contains"] else []
    for text in ("".join(vector["text"]), f"Hello,\n{''.join(vector['text'])}\nBye"):
        assert facts_about(["Hello", text]) == facts(*found, *(["secrets"] if "credentials" in found else []))


def test_nothing_is_found_in_no_text():
    assert facts_about([]) == facts_about(["", "\n"]) == facts()
