from __future__ import annotations

import json
from pathlib import Path

import pytest

from enforra.audit import AuditEvent, LocalAuditLogger


def event(tool_name: str) -> AuditEvent:
    return AuditEvent(
        timestamp="2027-01-01T00:00:00Z",
        agent="support-agent",
        tool_name=tool_name,
        decision="allow",
        status="executed",
        reason="Matched policy",
        args_redacted={},
    )


def test_the_log_stays_in_its_folder_when_the_program_goes_to_another_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "other").mkdir()
    monkeypatch.chdir(tmp_path)
    logger = LocalAuditLogger("logs/audit.jsonl")
    logger.append(event("first"))
    monkeypatch.chdir(tmp_path / "other")
    logger.append(event("second"))

    lines = (tmp_path / "logs/audit.jsonl").read_text(encoding="utf-8").splitlines()
    assert [json.loads(line)["tool_name"] for line in lines] == ["first", "second"]
    assert list((tmp_path / "other").iterdir()) == []
