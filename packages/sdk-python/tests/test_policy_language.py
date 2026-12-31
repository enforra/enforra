"""The policy language, the same as in the Node package. The cases are in packages/test-vectors."""

from __future__ import annotations

import json
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest

from enforra.policy import evaluate_policy, parse_policy_yaml

CASES = json.loads(
    (Path(__file__).parents[2] / "test-vectors" / "policy-language.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_decides_like_the_node_package(case: dict[str, Any]) -> None:
    if case["expect"] == "refused":
        with pytest.raises(ValueError):
            parse_policy_yaml(case["policy"])
        return

    call = case["call"]
    found = evaluate_policy(
        parse_policy_yaml(case["policy"]),
        agent=call["agent"],
        tool_name=call["tool"],
        args=call["args"],
        context=call.get("context"),
    )
    assert {"decision": found.decision, "matchedPolicyId": found.matched_policy_id} == case["expect"]


def rule(body: str) -> str:
    return f"version: 1\ndefaults:\n  decision: allow\npolicies:\n  - id: rule\n{body}\n    decision: block\n"


def decide(body: str, args: dict[str, Any]) -> str:
    return evaluate_policy(parse_policy_yaml(rule(body)), agent="a", tool_name="t", args=args).decision


ABOVE_500 = "    match: {tool: t}\n    conditions:\n      - {field: args.amount, operator: gt, value: 500}"


@pytest.mark.parametrize(
    ("amount", "expected"),
    [
        (Decimal("99999.99"), "block"),
        (Decimal("500"), "allow"),
        (Fraction(1001, 2), "block"),
        (float("inf"), "block"),
        (float("nan"), "allow"),
        (Decimal("NaN"), "allow"),
        (True, "allow"),
        (None, "allow"),
    ],
)
def test_compares_every_kind_of_number_that_python_has(amount: Any, expected: str) -> None:
    assert decide(ABOVE_500, {"amount": amount}) == expected


def test_a_decimal_equals_the_same_number() -> None:
    body = "    match: {tool: t}\n    conditions:\n      - {field: args.amount, operator: eq, value: 10}"
    assert decide(body, {"amount": Decimal("10.00")}) == "block"


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("    match: {tool: t}\n    condition: []", 'unknown field "condition", did you mean "conditions"?'),
        ("    match: {tool: t}\n    conditions:", 'empty field "conditions"'),
        ("    match: {tool: t}\n    decision: allow", 'line 8: the field "decision" stands there twice'),
        ('    match: {agent: "support-*"}', "patterns are not supported"),
        (
            "    match: {tool: t}\n    conditions:\n      - {field: amount, operator: gt, value: 5}",
            'must start with "args." or "context.", received "amount"',
        ),
        (
            '    match: {tool: t}\n    conditions:\n      - {field: args.amount, operator: lt, value: "5"}',
            "operator lt needs a number without quotes",
        ),
    ],
)
def test_says_what_is_wrong_with_a_rule(body: str, message: str) -> None:
    with pytest.raises(ValueError) as problem:
        parse_policy_yaml(rule(body))
    assert message in str(problem.value)


def test_anchors_and_merge_keys_still_work() -> None:
    policy = parse_policy_yaml(
        "version: 1\npolicies:\n"
        "  - &first {id: a, match: {tool: x}, decision: block}\n"
        "  - {<<: *first, id: b, match: {tool: y}}\n"
    )
    assert [(one.id, one.match.tool, one.decision) for one in policy.policies] == [
        ("a", "x", "block"),
        ("b", "y", "block"),
    ]
