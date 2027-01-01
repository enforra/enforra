from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

import pytest

from enforra import EnforraClient

POLICY_YAML = """
version: 1
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: lte
        value: 50
    decision: allow
  - id: approve-one-code
    match:
      tool: stripe.refund
    conditions:
      any:
        - field: args.code
          operator: eq
          value: "1e3"
    decision: require_approval
"""

POLICY: dict[str, Any] = {
    "version": 1,
    "defaults": {"decision": "block"},
    "policies": [
        {
            "id": "allow-small-refunds",
            "match": {"tool": "stripe.refund"},
            "conditions": [{"field": "args.amount", "operator": "lte", "value": 50}],
            "decision": "allow",
        },
        {
            "id": "approve-one-code",
            "match": {"tool": "stripe.refund"},
            "conditions": {"any": [{"field": "args.code", "operator": "eq", "value": "1e3"}]},
            "decision": "require_approval",
        },
    ],
}


def client_for(tmp_path: Path, **policy: Any) -> EnforraClient:
    return EnforraClient(audit_path=tmp_path / "audit.jsonl", agent="support-agent", **policy)


def decide(client: EnforraClient, **args: Any) -> tuple[str, str | None]:
    result = client.run_tool(tool_name="stripe.refund", args=args, handler=lambda: None)
    return result.decision, result.matched_policy_id


@pytest.mark.parametrize("kind", ["file", "text", "dict"])
def test_the_same_rules_decide_the_same_from_a_file_a_text_and_a_dict(tmp_path: Path, kind: str) -> None:
    path = tmp_path / "policy.yaml"
    path.write_text(POLICY_YAML, encoding="utf-8")
    given = {"file": {"policy_path": path}, "text": {"policy": POLICY_YAML}, "dict": {"policy": POLICY}}[kind]
    client = client_for(tmp_path, **given)

    assert decide(client, amount=50) == ("allow", "allow-small-refunds")
    assert decide(client, amount=51, code="1e3") == ("require_approval", "approve-one-code")
    assert decide(client, amount=51, code=1000) == ("block", None)
    assert client.policy_path == (str(path) if kind == "file" else None)


def test_refuses_both_arguments_at_once(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="policy_path or policy, not both"):
        client_for(tmp_path, policy_path=tmp_path / "policy.yaml", policy=POLICY)


def test_refuses_to_start_without_any(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="needs policy_path, for a file, or policy"):
        client_for(tmp_path)


@pytest.mark.parametrize("path", ["policy.yaml", "./rules/policy.yaml", "C:\\rules\\policy.yaml", Path("policy.yaml")])
def test_says_where_a_path_belongs(tmp_path: Path, path: Any) -> None:
    with pytest.raises(ValueError, match="for a file, use policy_path"):
        client_for(tmp_path, policy=path)


@pytest.mark.parametrize("empty", ["", {}])
def test_an_empty_policy_is_refused_and_not_taken_for_a_missing_one(tmp_path: Path, empty: Any) -> None:
    with pytest.raises(ValueError, match="policy version must be 1|must be a dict or a text"):
        client_for(tmp_path, policy=empty)


def test_a_misspelled_field_in_a_dict_gives_the_same_message_as_in_a_file(tmp_path: Path) -> None:
    misspelled = copy.deepcopy(POLICY)
    misspelled["policies"][0]["condition"] = misspelled["policies"][0].pop("conditions")
    path = tmp_path / "policy.yaml"
    path.write_text(POLICY_YAML.replace("conditions:", "condition:", 1), encoding="utf-8")

    with pytest.raises(ValueError) as of_the_dict:
        client_for(tmp_path, policy=misspelled)
    with pytest.raises(ValueError) as of_the_file:
        client_for(tmp_path, policy_path=path)

    assert 'did you mean "conditions"?' in str(of_the_dict.value)
    assert str(of_the_file.value) == f"{path}: {of_the_dict.value}"


def test_a_dict_that_changes_later_does_not_change_the_decisions(tmp_path: Path) -> None:
    policy = copy.deepcopy(POLICY)
    client = client_for(tmp_path, policy=policy)

    policy["defaults"]["decision"] = "allow"
    policy["policies"][0]["conditions"][0]["value"] = 1_000_000
    policy["policies"][1]["conditions"]["any"].clear()
    policy["policies"][1]["match"]["tool"] = "web.read"
    policy["policies"].append({"id": "allow-all", "match": {"tool": "*"}, "priority": 1, "decision": "allow"})

    assert decide(client, amount=51) == ("block", None)
    assert decide(client, amount=51, code="1e3") == ("require_approval", "approve-one-code")
