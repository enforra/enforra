from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from enforra import EnforraClient
from enforra.__main__ import main

ROOT = Path(__file__).parents[3]
VECTORS = ROOT / "packages" / "test-vectors"

POLICY = {
    "version": 1,
    "defaults": {"decision": "allow"},
    "policies": [],
}


def _run_cli(
    args: list[str], cwd: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> tuple[int, str, str]:
    monkeypatch.chdir(cwd)
    code = main(args)
    printed = capsys.readouterr()
    return code, printed.out, printed.err


@pytest.mark.parametrize(
    "vector_name",
    [
        "audit-chain-from-node.jsonl",
        "audit-chain-from-python.jsonl",
        "audit-chain-version-1.jsonl",
    ],
)
def test_verifies_valid_hash_chain_vectors_in_text_and_json(
    vector_name: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vector = VECTORS / vector_name
    expected_events = len([line for line in vector.read_text(encoding="utf-8").split("\n") if line.strip()])

    code, out, err = _run_cli(["audit", "verify", "--path", str(vector)], tmp_path, capsys, monkeypatch)
    assert (code, err) == (0, "")
    assert out == f"Audit verification: valid\nEvents checked: {expected_events}\n"

    code_json, out_json, err_json = _run_cli(
        ["audit", "verify", "--path", str(vector), "--json"], tmp_path, capsys, monkeypatch
    )
    assert (code_json, err_json) == (0, "")
    assert json.loads(out_json) == {"valid": True, "eventsChecked": expected_events}


def test_uses_default_audit_path_when_path_is_omitted(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    audit_path = tmp_path / ".enforra" / "audit.jsonl"
    client = EnforraClient(
        policy=POLICY, audit_path=audit_path, agent="support-agent", audit_integrity="hash_chain"
    )
    client.run_tool(tool_name="demo.echo", args={"secret": "top-secret-value"}, handler=lambda: "ok")

    code, out, err = _run_cli(["audit", "verify"], tmp_path, capsys, monkeypatch)
    assert (code, err) == (0, "")
    assert out == "Audit verification: valid\nEvents checked: 2\n"

    code_json, out_json, err_json = _run_cli(["audit", "verify", "--json"], tmp_path, capsys, monkeypatch)
    assert (code_json, err_json) == (0, "")
    assert json.loads(out_json) == {"valid": True, "eventsChecked": 2}


def test_reports_changed_log_in_text_and_json_without_leaking_log_contents(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    source = (VECTORS / "audit-chain-from-node.jsonl").read_text(encoding="utf-8")
    lines = [line for line in source.split("\n") if line.strip()]
    assert len(lines) >= 2
    marker = "SENSITIVE_CANARY_DO_NOT_ECHO"
    second = json.loads(lines[1])
    second["tool"] = marker
    tampered = tmp_path / "tampered.jsonl"
    tampered.write_text("\n".join([lines[0], json.dumps(second), *lines[2:]]) + "\n", encoding="utf-8")

    code, out, err = _run_cli(["audit", "verify", "--path", str(tampered)], tmp_path, capsys, monkeypatch)
    assert (code, err) == (1, "")
    assert out == (
        "Audit verification: invalid\n"
        "Events checked: 1\n"
        "First invalid line: 2\n"
        "Reason: audit event hash mismatch\n"
    )
    assert marker not in out

    code_json, out_json, err_json = _run_cli(
        ["audit", "verify", "--path", str(tampered), "--json"], tmp_path, capsys, monkeypatch
    )
    assert (code_json, err_json) == (1, "")
    assert json.loads(out_json) == {
        "valid": False,
        "eventsChecked": 1,
        "firstInvalidLine": 2,
        "reason": "audit event hash mismatch",
    }
    assert marker not in out_json


def test_explains_log_without_hash_chain_in_text_and_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    audit_path = tmp_path / ".enforra" / "audit.jsonl"
    client = EnforraClient(policy=POLICY, audit_path=audit_path, agent="support-agent")
    client.run_tool(tool_name="stripe.refund", args={"amount": 20}, handler=lambda: "ok")

    code, out, err = _run_cli(["audit", "verify"], tmp_path, capsys, monkeypatch)
    assert (code, err) == (1, "")
    assert out == (
        "Audit verification: not possible\n"
        "This log has no hash chain, so nobody can say whether it was changed. "
        "That is the default, and nothing is wrong with it.\n"
        'For a log that can be checked, create the client with audit_integrity="hash_chain" and a new file:\n'
        "https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md\n"
    )
    assert "Audit verification: invalid" not in out

    code_json, out_json, err_json = _run_cli(["audit", "verify", "--json"], tmp_path, capsys, monkeypatch)
    assert (code_json, err_json) == (1, "")
    assert json.loads(out_json) == {
        "valid": False,
        "eventsChecked": 0,
        "firstInvalidLine": 1,
        "reason": "audit log does not contain integrity metadata",
    }


def test_reports_empty_log_in_text_and_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    empty_log = tmp_path / "empty.jsonl"
    empty_log.write_text("   \n\n", encoding="utf-8")

    code, out, err = _run_cli(["audit", "verify", "--path", str(empty_log)], tmp_path, capsys, monkeypatch)
    assert (code, err) == (1, "")
    assert out == (
        "Audit verification: invalid\n"
        "Events checked: 0\n"
        "First invalid line: unknown\n"
        "Reason: audit log is empty\n"
    )

    code_json, out_json, err_json = _run_cli(
        ["audit", "verify", "--path", str(empty_log), "--json"], tmp_path, capsys, monkeypatch
    )
    assert (code_json, err_json) == (1, "")
    assert json.loads(out_json) == {
        "valid": False,
        "eventsChecked": 0,
        "reason": "audit log is empty",
    }


def test_reports_missing_log_on_stderr_in_text_and_on_stdout_in_json(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    code, out, err = _run_cli(["audit", "verify"], tmp_path, capsys, monkeypatch)
    expected_path = (tmp_path / ".enforra" / "audit.jsonl").resolve()
    assert (code, out) == (1, "")
    assert err == (
        f"Audit log not found: {expected_path}\n"
        "Run an Enforra-protected tool call first, then try again.\n"
    )

    code_json, out_json, err_json = _run_cli(
        ["audit", "verify", "--path", "missing.jsonl", "--json"], tmp_path, capsys, monkeypatch
    )
    assert (code_json, err_json) == (1, "")
    assert json.loads(out_json) == {
        "valid": False,
        "eventsChecked": 0,
        "reason": "Audit log not found",
    }


def test_python_m_enforra_audit_verify_subprocess(tmp_path: Path) -> None:
    source = str(ROOT / "packages" / "sdk-python" / "src")
    vector = str(VECTORS / "audit-chain-from-node.jsonl")
    done = subprocess.run(
        [sys.executable, "-m", "enforra", "audit", "verify", "--path", vector],
        cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": source},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.startswith("Audit verification: valid\n")
