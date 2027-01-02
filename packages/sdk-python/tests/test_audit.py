from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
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


BROKEN = b'{"tool_name":"half an ev'
# The logger writes the line breaks of the system.
LINE_BREAK = os.linesep.encode()


def tool_names(text: str) -> list[str]:
    return [json.loads(line)["tool_name"] for line in text.splitlines()]


def test_an_event_after_a_line_that_was_cut_off_gets_its_own_line(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    path.write_bytes(b'{"tool_name":"whole"}\n' + BROKEN)
    logger = LocalAuditLogger(path)
    logger.append(event("first"))
    logger.append(event("second"))

    before, after = path.read_bytes().split(BROKEN + LINE_BREAK)
    assert before == b'{"tool_name":"whole"}\n'
    assert tool_names(after.decode()) == ["first", "second"]


def test_threads_begin_only_one_new_line(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    path.write_bytes(BROKEN)
    # Two clients of one program can write to the same file.
    loggers = [LocalAuditLogger(path), LocalAuditLogger(path)]
    names = [f"tool-{number}" for number in range(200)]
    with ThreadPoolExecutor(16) as pool:
        list(pool.map(lambda number: loggers[number % 2].append(event(names[number])), range(200)))

    broken, rest = path.read_bytes().split(LINE_BREAK, 1)
    assert broken == BROKEN
    assert sorted(tool_names(rest.decode())) == sorted(names)


@pytest.mark.parametrize("before", [b'{"tool_name":"whole"}\n', b"", None])
def test_nothing_else_changes_in_a_log_that_is_whole_empty_or_not_there_yet(
    tmp_path: Path, before: bytes | None
) -> None:
    path = tmp_path / "audit.jsonl"
    if before is not None:
        path.write_bytes(before)
    logger = LocalAuditLogger(path)
    for name in ("first", "second"):
        logger.append(event(name))

    lines = [json.dumps(asdict(event(name)), separators=(",", ":")) + os.linesep for name in ("first", "second")]
    assert path.read_bytes() == (before or b"") + "".join(lines).encode()


def test_it_looks_again_after_an_event_that_could_not_be_written(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    logger = LocalAuditLogger(path)
    logger.append(event("first"))
    path.unlink()
    path.mkdir()
    with pytest.raises(OSError):
        logger.append(event("lost"))
    path.rmdir()
    path.write_bytes(BROKEN)
    logger.append(event("second"))

    assert path.read_bytes().startswith(BROKEN + LINE_BREAK + b"{")
