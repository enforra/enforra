from __future__ import annotations

import pytest

from enforra_guard import Guard, guard as guard_module
from fake_enforra import API_KEY, FakeEnforra


@pytest.fixture
def enforra(monkeypatch):
    """The stand-in for the API, with the environment pointing at it."""
    fake = FakeEnforra()
    for name in ("AGENT_KEY", "AGENT_ENVIRONMENT", "APPROVAL_WAIT_SECONDS", "SENT_LOG"):
        monkeypatch.delenv(f"ENFORRA_{name}", raising=False)
    monkeypatch.setenv("ENFORRA_API_KEY", API_KEY)
    monkeypatch.setenv("ENFORRA_API_BASE", fake.url)
    monkeypatch.setattr(Guard, "poll_seconds", 0.01)
    guard_module._told.clear()
    yield fake
    fake.close()
