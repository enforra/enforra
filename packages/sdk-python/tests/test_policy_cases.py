from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

from enforra.policy_cases import main

ROOT = Path(__file__).parents[3]
FOLDERS = ("policies", "policy-packs", "examples", "templates")
PAIRS = [
    (policy, cases)
    for folder in FOLDERS
    for policy in sorted((ROOT / folder).rglob("*.yaml"))
    if "node_modules" not in policy.parts
    for cases in (policy.with_suffix(".cases.yaml"), policy.with_name(f"{policy.stem}-cases.yaml"))
    if cases.exists()
]

POLICY = """
version: 1
policies:
  - id: allow-small-refunds
    match: {tool: stripe.refund}
    conditions:
      - {field: args.amount, operator: lte, value: 50}
    decision: allow
  - id: block-large-refunds
    match: {tool: stripe.refund}
    decision: block
"""

CASES = """
version: 1
cases:
  - name: small refund is allowed
    input:
      agent: support-agent
      tool: stripe.refund
      args: {amount: 20}
    expect:
      decision: allow
"""


@pytest.fixture
def run(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    def run(policy: str, cases: str) -> tuple[int, str, str]:
        (tmp_path / "policy.yaml").write_text(policy, encoding="utf-8")
        (tmp_path / "cases.yaml").write_text(cases, encoding="utf-8")
        code = main(
            ["test", "--policy", str(tmp_path / "policy.yaml"), "--cases", str(tmp_path / "cases.yaml")]
        )
        printed = capsys.readouterr()
        return code, printed.out, printed.err

    return run


def test_finds_the_policies_of_this_repository() -> None:
    assert {policy.relative_to(ROOT).parts[0] for policy, _ in PAIRS} >= {"policy-packs", "templates"}


@pytest.mark.parametrize(
    ("policy", "cases"), PAIRS, ids=[str(policy.relative_to(ROOT)) for policy, _ in PAIRS]
)
def test_passes_the_cases_of_this_repository(
    policy: Path, cases: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code = main(["test", "--policy", str(policy), "--cases", str(cases)])
    printed = capsys.readouterr()
    assert code == 0, printed.out + printed.err


def test_prints_a_case_that_passes(run) -> None:
    code, out, err = run(POLICY, CASES)
    assert (code, err) == (0, "")
    assert out == """Policy test results

PASS  small refund is allowed
  agent: support-agent
  tool: stripe.refund
  expected: allow
  actual: allow
  matched policy: allow-small-refunds

Summary:
1 passed, 0 failed
Rules without a case: block-large-refunds
"""


def test_prints_a_case_that_fails_and_ends_with_1(run) -> None:
    cases = CASES.replace("{amount: 20}", "{amount: 20.0, api_key: abc, note: für dich}").replace(
        "decision: allow", "decision: block\n      matchedPolicyId: block-large-refunds"
    )
    code, out, _ = run(POLICY, cases)
    assert code == 1
    assert out == """Policy test results

FAIL  small refund is allowed
  agent: support-agent
  tool: stripe.refund
  args: {"amount":20,"api_key":"[REDACTED]","note":"für dich"}
  expected: block
  actual: allow
  matched policy: allow-small-refunds
  reason: matched policy allow-small-refunds
  problem: expected decision block, received allow
  problem: expected matchedPolicyId block-large-refunds, received allow-small-refunds

Summary:
0 passed, 1 failed
Rules without a case: block-large-refunds
"""


def test_a_wrong_rule_fails_even_with_the_right_decision(run) -> None:
    cases = CASES.replace("stripe.refund", "other").replace(
        "decision: allow", "decision: block\n      matchedPolicyId: block-large-refunds"
    )
    code, out, _ = run(POLICY, cases)
    assert code == 1
    assert "  matched policy: default\n" in out
    assert "  problem: expected matchedPolicyId block-large-refunds, received none\n" in out


def test_says_when_a_policy_only_observes(run) -> None:
    cases = CASES.replace("amount: 20", "amount: 200").replace("decision: allow", "decision: block")
    code, out, _ = run("mode: observe\n" + POLICY, cases)
    assert code == 1
    assert (
        "  problem: expected decision block, received allow "
        "(the policy is in observe mode; enforced, it would be block)\n"
    ) in out
    assert run("mode: observe\n" + POLICY, cases.replace("decision: block", "decision: allow"))[0] == 0


@pytest.mark.parametrize(
    ("right", "wrong", "message"),
    [
        ("expect:", "expects:", 'case 1 has an unknown field "expects", did you mean "expect"?'),
        ("decision: allow", "decison: allow", 'unknown field "decison", did you mean "decision"?'),
        ("decision: allow", "decision: maybe", "expect.decision must be one of"),
        ("decision: allow", "decision: [allow]", "expect.decision must be one of"),
        ("decision: allow", "matchedPolicyId: allow-small-refunds", "expect.decision must be one of"),
        ("decision: allow", "{decision: allow, matchedPolicyId: 5}", "expect.matchedPolicyId must be"),
        ("agent: support-agent", "agnet: support-agent", 'input has an unknown field "agnet"'),
        ("agent: support-agent\n", "\n", "input.agent must be a non-empty string"),
        ("args: {amount: 20}", "", "input.args must be an object"),
        ("args: {amount: 20}", "args: [20]", "input.args must be an object"),
        ("args: {amount: 20}", "args: {}\n      context: x", "input.context must be an object"),
        ("args: {amount: 20}", "args: {urgent: yes}", 'cases file, line 8: write true, or put "yes"'),
        ("args: {amount: 20}", "args: {a: 1, a: 2}", 'cases file, line 8: the field "a" stands there twice'),
        ("args: {amount: 20}", "args: {", "cases file, line"),
        ("name: small refund is allowed", "name: 5", "case 1: name must be a non-empty string"),
        ("version: 1", "version: 2", "cases file version must be 1"),
        ("cases:", "case:", 'cases file has an unknown field "case", did you mean "cases"?'),
        (CASES, "version: 1\ncases: []", "at least one case"),
        (CASES, "", "cases file must be a YAML object"),
    ],
)
def test_a_mistake_in_the_cases_ends_with_1(run, right: str, wrong: str, message: str) -> None:
    assert right in CASES
    code, out, err = run(POLICY, CASES.replace(right, wrong))
    assert (code, out) == (1, "")
    assert "cases.yaml: " in err
    assert message in err


def test_a_mistake_in_the_policy_ends_with_1(run) -> None:
    code, out, err = run(POLICY.replace("conditions:", "condition:"), CASES)
    assert (code, out) == (1, "")
    assert 'policy.yaml: ' in err and 'did you mean "conditions"?' in err


@pytest.mark.parametrize("missing", ["policy.yaml", "cases.yaml"])
def test_a_missing_file_ends_with_1(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], missing: str
) -> None:
    (tmp_path / "policy.yaml").write_text(POLICY, encoding="utf-8")
    (tmp_path / "cases.yaml").write_text(CASES, encoding="utf-8")
    (tmp_path / missing).unlink()
    code = main(["test", "--policy", str(tmp_path / "policy.yaml"), "--cases", str(tmp_path / "cases.yaml")])
    printed = capsys.readouterr()
    assert (code, printed.out) == (1, "")
    assert str(tmp_path / missing) in printed.err


@pytest.mark.parametrize(
    "arguments",
    [[], ["test"], ["test", "--pol", "a", "--cases", "b"], ["test", "--policy", "a", "--case", "b"]],
)
def test_refuses_shortened_and_missing_options(
    arguments: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    with pytest.raises(SystemExit) as stopped:
        main(arguments)
    assert stopped.value.code == 2
    assert "usage: python -m enforra" in capsys.readouterr().err


@pytest.mark.parametrize(("decision", "code"), [("allow", 0), ("block", 1)])
def test_python_m_enforra_ends_with_this_code(tmp_path: Path, decision: str, code: int) -> None:
    (tmp_path / "policy.yaml").write_text(POLICY, encoding="utf-8")
    (tmp_path / "cases.yaml").write_text(CASES.replace("decision: allow", f"decision: {decision}"))
    source = str(ROOT / "packages" / "sdk-python" / "src")
    done = subprocess.run(
        [sys.executable, "-m", "enforra", "test", "--policy", "policy.yaml", "--cases", "cases.yaml"],
        cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": source},
        capture_output=True,
        text=True,
    )
    assert done.returncode == code, done.stderr
    assert done.stdout.startswith("Policy test results\n")
