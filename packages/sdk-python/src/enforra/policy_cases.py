"""Tries a policy with the calls in a file of cases: ``python -m enforra test --policy ... --cases ...``

packages/policy-simulator/src/index.ts does the same for the Node package, and both print the same."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .policy import (
    Decision,
    PolicyEvaluationResult,
    PolicyFile,
    _check_fields,
    _optional_non_empty_string,
    _validate_decision,
    evaluate_policy,
    load_policy_file,
)
from .policy_yaml import read_yaml
from .redaction import redact_payload

CASES_FILE_FIELDS = ("version", "cases")
CASE_FIELDS = ("name", "input", "expect")
INPUT_FIELDS = ("agent", "tool", "args", "context")
EXPECT_FIELDS = ("decision", "matchedPolicyId")


@dataclass(frozen=True)
class PolicyCase:
    name: str
    agent: str
    tool: str
    args: dict[str, Any]
    context: dict[str, Any] | None
    decision: Decision
    matched_policy_id: str | None


@dataclass(frozen=True)
class CaseResult:
    case: PolicyCase
    evaluation: PolicyEvaluationResult
    problems: tuple[str, ...]


def load_cases_file(path: str | Path) -> tuple[PolicyCase, ...]:
    try:
        return parse_cases(read_yaml(Path(path).read_text(encoding="utf-8"), "cases file"))
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from None


def parse_cases(parsed: Any) -> tuple[PolicyCase, ...]:
    _check_object(parsed, CASES_FILE_FIELDS, "cases file")
    version = parsed.get("version")
    if isinstance(version, bool) or version != 1:
        raise ValueError("cases file version must be 1")
    cases = parsed.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("cases file must include a cases array with at least one case")
    return tuple(_parse_case(case, f"case {number}") for number, case in enumerate(cases, start=1))


def run_cases(policy_file: PolicyFile, cases: Sequence[PolicyCase]) -> tuple[CaseResult, ...]:
    return tuple(_run_case(policy_file, case) for case in cases)


def format_results(policy_file: PolicyFile, results: Sequence[CaseResult]) -> str:
    lines = ["Policy test results", ""]
    for result in results:
        case, found = result.case, result.evaluation
        lines.append(f"{'FAIL' if result.problems else 'PASS'}  {case.name}")
        lines.append(f"  agent: {case.agent}")
        lines.append(f"  tool: {case.tool}")
        if result.problems:
            lines.append(f"  args: {_as_json(redact_payload(case.args))}")
        lines.append(f"  expected: {case.decision}")
        lines.append(f"  actual: {found.decision}")
        lines.append(f"  matched policy: {found.matched_policy_id or 'default'}")
        if result.problems:
            lines.append(f"  reason: {found.reason}")
            lines.extend(f"  problem: {problem}" for problem in result.problems)
        lines.append("")

    failed = sum(1 for result in results if result.problems)
    lines += ["Summary:", f"{len(results) - failed} passed, {failed} failed"]
    reached = {result.evaluation.matched_policy_id for result in results}
    untested = [policy.id for policy in policy_file.policies if policy.id not in reached]
    if untested:
        lines.append(f"Rules without a case: {', '.join(untested)}")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    """Returns 0 when all cases pass, and 1 when a case fails or a file has a mistake."""
    parser = argparse.ArgumentParser(prog="python -m enforra", allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)
    test = commands.add_parser("test", help="try a policy with a file of cases", allow_abbrev=False)
    test.add_argument("--policy", required=True, metavar="PATH", help="the policy, in YAML")
    test.add_argument("--cases", required=True, metavar="PATH", help="the cases, in YAML")
    options = parser.parse_args(argv)

    try:
        policy_file = load_policy_file(options.policy)
        results = run_cases(policy_file, load_cases_file(options.cases))
    except OSError as error:
        print(f"{error.filename}: {error.strerror}", file=sys.stderr)
        return 1
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1

    print(format_results(policy_file, results))
    return 1 if any(result.problems for result in results) else 0


def _parse_case(raw: Any, where: str) -> PolicyCase:
    _check_object(raw, CASE_FIELDS, where)
    name = _required_text(raw.get("name"), f"{where}: name")
    where = f'{where} "{name}"'

    call = raw.get("input")
    _check_object(call, INPUT_FIELDS, f"{where}: input")
    args, context = call.get("args"), call.get("context")
    if not isinstance(args, dict):
        raise ValueError(f"{where}: input.args must be an object, or {{}} for a call without any")
    if context is not None and not isinstance(context, dict):
        raise ValueError(f"{where}: input.context must be an object")

    expect = raw.get("expect")
    _check_object(expect, EXPECT_FIELDS, f"{where}: expect")
    decision = expect.get("decision")
    try:
        _validate_decision(decision)
    except ValueError as error:
        raise ValueError(f"{where}: expect.{error}") from None

    return PolicyCase(
        name=name,
        agent=_required_text(call.get("agent"), f"{where}: input.agent"),
        tool=_required_text(call.get("tool"), f"{where}: input.tool"),
        args=args,
        context=context,
        decision=decision,
        matched_policy_id=_optional_non_empty_string(
            expect.get("matchedPolicyId"), f"{where}: expect.matchedPolicyId"
        ),
    )


def _check_object(raw: Any, known: tuple[str, ...], where: str) -> None:
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be a YAML object")
    _check_fields(raw, known, where)


def _required_text(value: Any, field: str) -> str:
    text = _optional_non_empty_string(value, field)
    if text is None:
        raise ValueError(f"{field} must be a non-empty string")
    return text


def _run_case(policy_file: PolicyFile, case: PolicyCase) -> CaseResult:
    found = evaluate_policy(
        policy_file, agent=case.agent, tool_name=case.tool, args=case.args, context=case.context
    )
    problems = []
    if found.decision != case.decision:
        hint = (
            ""
            if found.observed_decision == found.decision
            else f" (the policy is in observe mode; enforced, it would be {found.observed_decision})"
        )
        problems.append(f"expected decision {case.decision}, received {found.decision}{hint}")
    if case.matched_policy_id is not None and found.matched_policy_id != case.matched_policy_id:
        problems.append(
            f"expected matchedPolicyId {case.matched_policy_id}, "
            f"received {found.matched_policy_id or 'none'}"
        )
    return CaseResult(case=case, evaluation=found, problems=tuple(problems))


def _as_json(value: Any) -> str:
    """On one line and without spaces, as Node.js writes it."""
    return json.dumps(_whole_numbers(value), ensure_ascii=False, separators=(",", ":"))


def _whole_numbers(value: Any) -> Any:
    """Node.js has one kind of number, so there 20.0 is written as 20."""
    if isinstance(value, dict):
        return {key: _whole_numbers(nested) for key, nested in value.items()}
    if isinstance(value, list):
        return [_whole_numbers(nested) for nested in value]
    return int(value) if isinstance(value, float) and value.is_integer() else value
