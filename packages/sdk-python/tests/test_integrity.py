"""`audit_integrity="hash_chain"` and `verify_audit_log`. packages/test-vectors has logs that Node.js checks as well."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from decimal import localcontext
from pathlib import Path
from typing import Any, Callable

import pytest

from enforra import AuditVerificationResult, EnforraClient, verify_audit_log
from enforra.integrity import _number, _place_in_object

VECTORS = Path(__file__).parents[2] / "test-vectors"
POLICY: dict[str, Any] = {"version": 1, "defaults": {"decision": "log_only"}, "policies": []}


def client_for(path: Path, integrity: Any = "hash_chain") -> EnforraClient:
    return EnforraClient(policy=POLICY, audit_path=path, agent="support", audit_integrity=integrity)


def call(client: EnforraClient, **args: Any) -> Any:
    return client.run_tool(tool_name="refund", args=args, handler=lambda: "done")


@pytest.fixture
def log(tmp_path: Path) -> Path:
    """Four events: two for each call."""
    path = tmp_path / "audit.jsonl"
    client = client_for(path)
    call(client, amount=20)
    call(client, amount=30.0)
    return path


@pytest.mark.parametrize("name", ["from-python", "from-node", "version-1"])
def test_accepts_the_logs_that_node_accepts(name: str) -> None:
    path = VECTORS / f"audit-chain-{name}.jsonl"
    assert verify_audit_log(path) == AuditVerificationResult(True, path.read_bytes().count(b"\n"))


def test_every_event_holds_the_hash_of_the_one_before(log: Path) -> None:
    chain = [json.loads(line)["integrity"] for line in log.read_text().splitlines()]
    assert [link["previousHash"] for link in chain] == [None, *(link["hash"] for link in chain[:-1])]
    assert {(link["algorithm"], link["version"]) for link in chain} == {("sha256", 2)}
    assert verify_audit_log(str(log)) == AuditVerificationResult(True, 4)


def test_nothing_changes_without_it(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    call(EnforraClient(policy=POLICY, audit_path=path, agent="support"), id=2**60)
    first = json.loads(path.read_text().splitlines()[0])
    assert "integrity" not in first
    assert first["args_redacted"] == {"id": 2**60}


def test_refuses_another_mode(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match='"none" or "hash_chain", not \'sha256\''):
        client_for(tmp_path / "audit.jsonl", "sha256")


def rewrite(log: Path, change: Callable[[list[str]], None]) -> None:
    lines = log.read_text().splitlines()
    change(lines)
    log.write_text("".join(f"{line}\n" for line in lines))


def change_value(lines: list[str]) -> None:
    assert "30.0" in lines[2]
    lines[2] = lines[2].replace("30.0", "31.0")


def remove_event(lines: list[str]) -> None:
    del lines[1]


def remove_first_event(lines: list[str]) -> None:
    del lines[0]


def swap_events(lines: list[str]) -> None:
    lines[1], lines[2] = lines[2], lines[1]


def cut_off(lines: list[str]) -> None:
    lines[3] = lines[3][:-20]


def remove_hashes(lines: list[str]) -> None:
    event = json.loads(lines[0])
    del event["integrity"]
    lines[0] = json.dumps(event)


def write_nan(lines: list[str]) -> None:
    lines[2] = lines[2].replace("30.0", "NaN")


def write_a_list(lines: list[str]) -> None:
    lines[1] = "[]"


@pytest.mark.parametrize(
    ("change", "line", "reason"),
    [
        (change_value, 3, "audit event hash mismatch"),
        (remove_event, 2, "broken hash chain"),
        (remove_first_event, 1, "broken hash chain"),
        (swap_events, 2, "broken hash chain"),
        (cut_off, 4, "invalid JSON line"),
        (write_nan, 3, "invalid JSON line"),
        (write_a_list, 2, "audit event is not a JSON object"),
        (remove_hashes, 1, "audit log does not contain integrity metadata"),
    ],
)
def test_finds_the_first_wrong_line(
    log: Path, change: Callable[[list[str]], None], line: int, reason: str
) -> None:
    rewrite(log, change)
    assert verify_audit_log(log) == AuditVerificationResult(False, line - 1, line, reason)


def test_a_change_that_python_calls_equal_is_no_change(log: Path) -> None:
    """Node.js cannot tell `30` from `30.0` either."""
    rewrite(log, lambda lines: lines.__setitem__(2, lines[2].replace("30.0", "30")))
    assert verify_audit_log(log).valid


def test_says_when_there_is_no_log_or_nothing_in_it(tmp_path: Path) -> None:
    missing = verify_audit_log(tmp_path / "missing.jsonl")
    assert (missing.valid, missing.events_checked, missing.first_invalid_line) == (False, 0, None)
    assert "No such file" in str(missing.reason)

    (tmp_path / "empty.jsonl").write_text("\n")
    assert verify_audit_log(tmp_path / "empty.jsonl") == AuditVerificationResult(
        False, 0, reason="audit log is empty"
    )


@pytest.mark.parametrize(
    ("change", "error"),
    [(cut_off, "is not a complete audit event"), (lambda lines: lines.append("{}"), "use a new file")],
)
def test_no_tool_runs_when_the_log_is_no_whole_chain(
    log: Path, change: Callable[[list[str]], None], error: str
) -> None:
    rewrite(log, change)
    before = log.read_bytes()
    result = call(client_for(log), amount=1)

    assert (result.executed, result.audit_failed) == (False, True)
    assert error in str(result.error)
    assert log.read_bytes() == before


def test_goes_on_with_an_old_log(log: Path) -> None:
    call(client_for(log), amount=40)
    assert verify_audit_log(log) == AuditVerificationResult(True, 6)


def test_goes_on_with_a_log_from_before_version_2(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    path.write_bytes((VECTORS / "audit-chain-version-1.jsonl").read_bytes())
    call(client_for(path), hash="kept")
    assert verify_audit_log(path) == AuditVerificationResult(True, 4)


def test_goes_on_when_only_the_last_line_break_is_missing(log: Path) -> None:
    log.write_bytes(log.read_bytes().rstrip())
    call(client_for(log), amount=40)
    assert verify_audit_log(log) == AuditVerificationResult(True, 6)


def test_goes_on_after_an_event_that_is_longer_than_one_read(log: Path) -> None:
    call(client_for(log), text="long " * 50_000)
    call(client_for(log), amount=40)
    assert verify_audit_log(log) == AuditVerificationResult(True, 8)


def test_many_threads_and_two_clients_write_one_chain(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    clients = [client_for(path), client_for(tmp_path / "." / "audit.jsonl")]
    with ThreadPoolExecutor(16) as pool:
        results = list(pool.map(lambda number: call(clients[number % 2], number=number), range(200)))

    assert all(result.ok for result in results)
    assert verify_audit_log(path) == AuditVerificationResult(True, 400)


def test_writes_large_integers_as_texts(tmp_path: Path) -> None:
    path = tmp_path / "audit.jsonl"
    call(client_for(path), ids=[2**53 - 1, 2**53, -(10**20)], flag=True)
    assert json.loads(path.read_text().splitlines()[0])["args_redacted"] == {
        "ids": [2**53 - 1, str(2**53), str(-(10**20))],
        "flag": True,
    }
    assert verify_audit_log(path).valid


@pytest.mark.parametrize(
    ("number", "text"),
    [
        (20.0, "20"),
        (-0.0, "0"),
        (0.5, "0.5"),
        (-12.25, "-12.25"),
        (1e-06, "0.000001"),
        (1e-07, "1e-7"),
        (1.5e-07, "1.5e-7"),
        (1e16, "10000000000000000"),
        (1.2345e20, "123450000000000000000"),
        (1e21, "1e+21"),
        (-1.5e300, "-1.5e+300"),
        (5e-324, "5e-324"),
        (float("inf"), "null"),
    ],
)
def test_writes_numbers_as_javascript_does(number: float, text: str) -> None:
    assert _number(number) == text


def test_the_precision_of_decimal_in_the_program_does_not_matter(tmp_path: Path) -> None:
    with localcontext() as context:
        context.prec = 4
        assert _number(1234.56) == "1234.56"
        call(client_for(tmp_path / "audit.jsonl"), amount=1234.56)
    assert verify_audit_log(tmp_path / "audit.jsonl").valid


@pytest.mark.parametrize("depth", [500, 100_000])
def test_says_when_an_event_is_nested_too_deeply(log: Path, depth: int) -> None:
    def nest(lines: list[str]) -> None:
        lines[2] = lines[2].replace("30.0", '{"a":' * depth + "1" + "}" * depth)

    rewrite(log, nest)
    assert verify_audit_log(log) == AuditVerificationResult(False, 2, 3, "audit event is nested too deeply")


def test_sorts_names_as_javascript_does() -> None:
    names = ["a", "10", "\uffff", "9", "09", "B", "😀", "4294967294", "4294967295", "-1"]
    assert sorted(names, key=_place_in_object) == [
        *("9", "10", "4294967294"),
        *("-1", "09", "4294967295", "B", "a", "😀", "\uffff"),
    ]
