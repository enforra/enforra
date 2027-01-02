from __future__ import annotations

import difflib
import math
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal
from numbers import Real
from pathlib import Path
from typing import Any, Literal, cast

from .policy_yaml import read_yaml

Decision = Literal["allow", "block", "require_approval", "log_only"]
ConditionOperator = Literal[
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
    "not_contains",
    "starts_with",
    "ends_with",
    "includes",
    "not_includes",
]
ConditionGroupOperator = Literal["all", "any"]

VALID_DECISIONS = {"allow", "block", "require_approval", "log_only"}
VALID_OPERATORS = {
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
    "not_contains",
    "starts_with",
    "ends_with",
    "includes",
    "not_includes",
}
NUMERIC_OPERATORS = {"gt", "gte", "lt", "lte"}
TEXT_OPERATORS = {"contains", "not_contains", "starts_with", "ends_with"}

# In a match, "*" stands for every agent or every tool.
ANY_NAME = "*"

POLICY_FILE_FIELDS = ("version", "mode", "observe_only", "defaults", "policies")
DEFAULTS_FIELDS = ("decision",)
RULE_FIELDS = ("id", "description", "priority", "match", "conditions", "decision")
MATCH_FIELDS = ("agent", "tool")
CONDITION_GROUP_FIELDS = ("all", "any")
CONDITION_FIELDS = ("field", "operator", "value")

# What a path in a condition leads to when nothing is there. None is a value that somebody has sent.
_MISSING = object()


@dataclass(frozen=True)
class PolicyCondition:
    field: str
    operator: ConditionOperator
    value: str | int | float | bool


@dataclass(frozen=True)
class PolicyConditionGroup:
    all: tuple[PolicyCondition, ...] | None = None
    any: tuple[PolicyCondition, ...] | None = None


@dataclass(frozen=True)
class PolicyMatch:
    agent: str | None = None
    tool: str | None = None


@dataclass(frozen=True)
class PolicyRule:
    id: str
    match: PolicyMatch
    decision: Decision
    description: str | None = None
    priority: int | None = None
    conditions: tuple[PolicyCondition, ...] | PolicyConditionGroup | None = None


@dataclass(frozen=True)
class PolicyFile:
    version: Literal[1]
    policies: tuple[PolicyRule, ...]
    mode: Literal["enforce", "observe"] | None = None
    observe_only: bool = False
    defaults: dict[str, Decision] | None = None


@dataclass(frozen=True)
class PolicyEvaluationResult:
    decision: Decision
    matched_policy_id: str | None
    reason: str
    evaluated_at: str
    policy_version: Literal[1]
    enforcement_mode: Literal["enforce", "observe"]
    observed_decision: Decision


def load_policy_file(path: str | Path) -> PolicyFile:
    source = Path(path).read_text(encoding="utf-8")
    try:
        return parse_policy_yaml(source)
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from None


def load_policy(policy: dict[str, Any] | str) -> PolicyFile:
    """The rules themselves, as a dict or as a text in YAML."""
    parsed = read_yaml(policy) if isinstance(policy, str) else policy
    if not isinstance(parsed, dict) and not isinstance(parsed, list):  # a path is read as one plain text
        raise ValueError("policy must be a dict or a text in YAML: for a file, use policy_path")
    return parse_policy(parsed)


def parse_policy_yaml(source: str) -> PolicyFile:
    return parse_policy(read_yaml(source))


def parse_policy(parsed: Any) -> PolicyFile:
    """Checks the rules and copies them: a later change to ``parsed`` does not reach the result."""
    if not isinstance(parsed, dict):
        raise ValueError("policy file must be a YAML object")
    _check_fields(parsed, POLICY_FILE_FIELDS, "policy file")

    version = parsed.get("version")
    if isinstance(version, bool) or version != 1:
        raise ValueError("policy version must be 1")

    policies_raw = parsed.get("policies")
    if not isinstance(policies_raw, list):
        raise ValueError("policy file must include a policies array")

    defaults = parsed.get("defaults")
    parsed_defaults: dict[str, Decision] | None = None
    if defaults is not None:
        if not isinstance(defaults, dict):
            raise ValueError("defaults must be an object")
        _check_fields(defaults, DEFAULTS_FIELDS, "defaults")
        default_decision = defaults.get("decision")
        if default_decision is not None:
            parsed_defaults = {"decision": _parse_decision(default_decision)}

    mode = parsed.get("mode")
    if mode is not None and mode not in {"enforce", "observe"}:
        raise ValueError("mode must be enforce or observe")

    observe_only = parsed.get("observe_only", False)
    if not isinstance(observe_only, bool):
        raise ValueError("observe_only must be a boolean")

    policies = tuple(_parse_policy_rule(entry) for entry in policies_raw)
    return PolicyFile(
        version=1,
        mode=mode,
        observe_only=observe_only,
        defaults=parsed_defaults,
        policies=policies,
    )


def evaluate_policy(
    policy_file: PolicyFile,
    *,
    agent: str,
    tool_name: str,
    args: dict[str, Any],
    context: dict[str, Any] | None = None,
) -> PolicyEvaluationResult:
    matched_policy = None
    for policy in _get_policies_in_evaluation_order(policy_file.policies):
        if _policy_matches(policy, agent=agent, tool_name=tool_name, args=args, context=context):
            matched_policy = policy
            break

    observed_decision = (
        matched_policy.decision
        if matched_policy is not None
        else (policy_file.defaults or {}).get("decision", "block")
    )
    enforcement_mode: Literal["enforce", "observe"] = (
        "observe" if policy_file.mode == "observe" or policy_file.observe_only else "enforce"
    )
    effective_decision = observed_decision
    if enforcement_mode == "observe" and observed_decision in {"block", "require_approval"}:
        effective_decision = "allow"

    reason = (
        f"matched policy {matched_policy.id}"
        if matched_policy is not None
        else f"no matching policy; default decision {observed_decision}"
    )

    return PolicyEvaluationResult(
        decision=effective_decision,
        matched_policy_id=matched_policy.id if matched_policy is not None else None,
        reason=reason,
        evaluated_at=_utc_timestamp(),
        policy_version=1,
        enforcement_mode=enforcement_mode,
        observed_decision=observed_decision,
    )


def _parse_policy_rule(raw: Any) -> PolicyRule:
    if not isinstance(raw, dict):
        raise ValueError("policy rule must be an object")

    rule_id = raw.get("id")
    if not isinstance(rule_id, str) or not rule_id:
        raise ValueError("policy rule id must be a non-empty string")

    _check_fields(raw, RULE_FIELDS, f"policy {rule_id}")

    match_raw = raw.get("match")
    if not isinstance(match_raw, dict):
        raise ValueError(f"policy {rule_id} must include match")
    _check_fields(match_raw, MATCH_FIELDS, f"policy {rule_id} match")

    match = PolicyMatch(
        agent=_optional_name(match_raw.get("agent"), "match.agent"),
        tool=_optional_name(match_raw.get("tool"), "match.tool"),
    )

    if match.agent is None and match.tool is None and raw.get("conditions") is None:
        raise ValueError(
            f"policy {rule_id} must include match.agent, match.tool, or conditions"
        )

    decision = _parse_decision(raw.get("decision"))

    priority = raw.get("priority")
    if isinstance(priority, float) and priority.is_integer():  # 1.0 and 1 are the same number in the Node package
        priority = int(priority)
    if priority is not None and (
        isinstance(priority, bool) or not isinstance(priority, int) or priority <= 0
    ):
        raise ValueError(f"policy {rule_id} priority must be a positive integer")

    description = raw.get("description")
    if description is not None and not isinstance(description, str):
        raise ValueError(f"policy {rule_id} description must be a string")

    conditions = _parse_conditions(raw.get("conditions"), rule_id)
    return PolicyRule(
        id=rule_id,
        description=description,
        priority=priority,
        match=match,
        conditions=conditions,
        decision=decision,
    )


def _parse_conditions(
    raw: Any, rule_id: str
) -> tuple[PolicyCondition, ...] | PolicyConditionGroup | None:
    if raw is None:
        return None
    if isinstance(raw, list):
        if not raw:
            raise ValueError(f"policy {rule_id} conditions list cannot be empty")
        return tuple(_parse_condition(condition, rule_id) for condition in raw)
    if isinstance(raw, dict):
        _check_fields(raw, CONDITION_GROUP_FIELDS, f"policy {rule_id} conditions")
        has_all = "all" in raw
        has_any = "any" in raw
        if not has_all and not has_any:
            raise ValueError(f"policy {rule_id} condition group must include all or any")
        all_conditions = None
        any_conditions = None
        if has_all:
            if not isinstance(raw["all"], list) or not raw["all"]:
                raise ValueError(f"policy {rule_id} conditions.all must be a non-empty list")
            all_conditions = tuple(_parse_condition(condition, rule_id) for condition in raw["all"])
        if has_any:
            if not isinstance(raw["any"], list) or not raw["any"]:
                raise ValueError(f"policy {rule_id} conditions.any must be a non-empty list")
            any_conditions = tuple(_parse_condition(condition, rule_id) for condition in raw["any"])
        return PolicyConditionGroup(all=all_conditions, any=any_conditions)
    raise ValueError(f"policy {rule_id} conditions must be a list or group")


def _parse_condition(raw: Any, rule_id: str) -> PolicyCondition:
    if not isinstance(raw, dict):
        raise ValueError(f"policy {rule_id} condition must be an object")
    _check_fields(raw, CONDITION_FIELDS, f"policy {rule_id} condition")

    field = raw.get("field")
    operator = raw.get("operator")
    value = raw.get("value")
    if not isinstance(field, str) or not field:
        raise ValueError(f"policy {rule_id} condition field must be a non-empty string")
    if not _is_rooted_field(field):
        raise ValueError(
            f'policy {rule_id} condition field must start with "args." or "context.", received "{field}"'
        )
    if operator not in VALID_OPERATORS:
        raise ValueError(
            f"policy {rule_id} condition operator must be one of {sorted(VALID_OPERATORS)}"
        )
    if not isinstance(value, (str, int, float, bool)) or (isinstance(value, float) and not math.isfinite(value)):
        raise ValueError(f"policy {rule_id} condition value must be a text, a finite number, or a boolean")
    if operator in NUMERIC_OPERATORS and not _is_number(value):
        raise ValueError(f"policy {rule_id} operator {operator} needs a number without quotes")
    if operator in TEXT_OPERATORS and not isinstance(value, str):  # without quotes, 2.0 would be looked for as "2"
        raise ValueError(f"policy {rule_id} operator {operator} needs a text: put the value in quotes")
    return PolicyCondition(field=field, operator=operator, value=value)


def _policy_matches(
    policy: PolicyRule,
    *,
    agent: str,
    tool_name: str,
    args: dict[str, Any],
    context: dict[str, Any] | None,
) -> bool:
    if policy.match.agent not in (None, ANY_NAME, agent):
        return False
    if policy.match.tool is not None and policy.match.tool != "*" and policy.match.tool != tool_name:
        return False
    return _conditions_match(policy, args=args, context=context)


def _conditions_match(
    policy: PolicyRule, *, args: dict[str, Any], context: dict[str, Any] | None
) -> bool:
    def is_met(condition: PolicyCondition) -> bool:
        return _evaluate_condition(condition, args=args, context=context, decision=policy.decision)

    conditions = policy.conditions
    if conditions is None:
        return True
    if isinstance(conditions, tuple):
        return all(map(is_met, conditions))
    if conditions.all is not None and not all(map(is_met, conditions.all)):
        return False
    return conditions.any is None or any(map(is_met, conditions.any))


def _evaluate_condition(
    condition: PolicyCondition,
    *,
    args: dict[str, Any],
    context: dict[str, Any] | None,
    decision: Decision,
) -> bool:
    actual = _get_path_value(condition.field, args=args, context=context)
    if actual is _MISSING:
        return False

    # A text, a number and True or False can only be compared with their own kind, and None, a list or an object with none.
    # What cannot be compared can stop a call, and never let one through.
    stops = decision in {"block", "require_approval"}
    if condition.operator == "eq":
        return _is_same_value(actual, condition.value) or (stops and _is_switch(actual, condition.value))
    if condition.operator == "neq":
        if _kind(actual) == _kind(condition.value):
            return not _is_same_value(actual, condition.value)
        return stops
    if condition.operator == "gt":
        return _compare_numbers(actual, condition.value, lambda left, right: left > right)
    if condition.operator == "gte":
        return _compare_numbers(actual, condition.value, lambda left, right: left >= right)
    if condition.operator == "lt":
        return _compare_numbers(actual, condition.value, lambda left, right: left < right)
    if condition.operator == "lte":
        return _compare_numbers(actual, condition.value, lambda left, right: left <= right)
    # Texts and lists have operators of their own. Otherwise, a model could send a path as a list with one path in it,
    # and "contains no .env" would be true for that list.
    if condition.operator == "contains":
        return isinstance(actual, str) and _as_text(condition.value) in actual
    if condition.operator == "not_contains":
        return isinstance(actual, str) and _as_text(condition.value) not in actual
    if condition.operator == "starts_with":
        return isinstance(actual, str) and actual.startswith(_as_text(condition.value))
    if condition.operator == "ends_with":
        return isinstance(actual, str) and actual.endswith(_as_text(condition.value))
    if condition.operator in {"includes", "not_includes"}:
        if not isinstance(actual, (list, tuple, set, frozenset)):
            return False
        has_it = any(_is_same_value(entry, condition.value) for entry in actual)
        return has_it if condition.operator == "includes" else not has_it
    raise ValueError(f"unsupported operator {condition.operator}")


def _is_number(value: Any) -> bool:
    """Decimal is how Python programs count money. To Python, True is a number as well, and here it is not."""
    return isinstance(value, (Real, Decimal)) and not isinstance(value, bool)


def _kind(value: Any) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "text"
    return "number" if _is_number(value) else "other"


def _is_switch(actual: Any, expected: str | int | float | bool) -> bool:
    """Many programs write 1 for True and 0 for False."""
    return {_kind(actual), _kind(expected)} == {"boolean", "number"} and bool(actual == expected)


def _is_same_value(actual: Any, expected: str | int | float | bool) -> bool:
    if isinstance(expected, bool) or isinstance(actual, bool):
        return isinstance(expected, bool) and isinstance(actual, bool) and actual == expected
    if isinstance(expected, str):
        return isinstance(actual, str) and actual == expected
    return _is_number(actual) and bool(actual == expected)


def _as_text(value: str | int | float | bool) -> str:
    """The text of a value from the policy file, as the Node package writes it."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _compare_numbers(actual: Any, expected: Any, compare: Any) -> bool:
    if not _is_number(actual) or not _is_number(expected):
        return False
    try:
        return bool(compare(actual, expected))
    except (ArithmeticError, TypeError):  # such as Decimal("NaN"), which is neither more nor less
        return False


def _is_rooted_field(field: str) -> bool:
    root, *segments = field.split(".")
    return root in ("args", "context") and bool(segments) and all(segments)


def _get_path_value(field: str, *, args: dict[str, Any], context: dict[str, Any] | None) -> Any:
    root, *segments = field.split(".")
    if not segments:
        return _MISSING

    if root == "args":
        current: Any = args
    elif root == "context":
        current = context
    else:
        return _MISSING

    for segment in segments:
        if not isinstance(current, Mapping) or segment not in current:
            return _MISSING
        current = current[segment]
    return current


def _get_policies_in_evaluation_order(policies: tuple[PolicyRule, ...]) -> tuple[PolicyRule, ...]:
    indexed = list(enumerate(policies))
    indexed.sort(
        key=lambda entry: (
            entry[1].priority is None,
            entry[1].priority if entry[1].priority is not None else 0,
            entry[0],
        )
    )
    return tuple(policy for _, policy in indexed)


def _check_fields(raw: dict[Any, Any], known: tuple[str, ...], where: str) -> None:
    """A misspelled field must not go unnoticed: without its conditions, a rule counts for every call."""
    for name, value in raw.items():
        if name not in known:
            near = difflib.get_close_matches(str(name), known, n=1)
            hint = f', did you mean "{near[0]}"?' if near else f". Known fields: {', '.join(known)}"
            raise ValueError(f'{where} has an unknown field "{name}"{hint}')
        if value is None:
            raise ValueError(f'{where} has an empty field "{name}"')


def _optional_name(value: Any, field: str) -> str | None:
    name = _optional_non_empty_string(value, field)
    if name is not None and name != ANY_NAME and ANY_NAME in name:
        raise ValueError(
            f'{field} "{name}": patterns are not supported, use the exact name, or "*" for all'
        )
    return name


def _optional_non_empty_string(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise ValueError(f"{field_name} must be a non-empty string")
    return value


def _parse_decision(value: Any) -> Decision:
    if not isinstance(value, str) or value not in VALID_DECISIONS:
        raise ValueError(f"decision must be one of {sorted(VALID_DECISIONS)}")
    return cast("Decision", value)


def _utc_timestamp() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
