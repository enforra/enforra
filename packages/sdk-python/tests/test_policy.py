from __future__ import annotations

import pytest

from enforra.policy import evaluate_policy, parse_policy_yaml


def policy_for(match: str) -> str:
    return f"""
version: 1
defaults:
  decision: allow
policies:
  - id: stop-it
    match: {{{match}}}
    decision: block
"""


@pytest.mark.parametrize("name", ["web.*", "*.delete", "web.*.read", "**"])
def test_refuses_a_pattern_as_tool_name_when_the_policy_is_loaded(name: str) -> None:
    with pytest.raises(ValueError, match="patterns are not supported") as error:
        parse_policy_yaml(policy_for(f'tool: "{name}"'))

    assert f'match.tool "{name}"' in str(error.value)


@pytest.mark.parametrize("name", ['""', "5", "[web.read]"])
def test_refuses_a_tool_name_that_is_not_a_text(name: str) -> None:
    with pytest.raises(ValueError, match="match.tool must be a non-empty string"):
        parse_policy_yaml(policy_for(f"tool: {name}"))


@pytest.mark.parametrize(
    ("match", "tool_name", "expected_decision"),
    [
        ('tool: "*"', "web.read", "block"),
        ('tool: "*"', "db.delete", "block"),
        ("tool: web.read", "web.read", "block"),
        ("tool: web.read", "web.search", "allow"),
        ("agent: blog-agent", "web.read", "block"),
    ],
)
def test_blocks_only_the_tools_that_a_rule_names(
    match: str, tool_name: str, expected_decision: str
) -> None:
    result = evaluate_policy(
        parse_policy_yaml(policy_for(match)), agent="blog-agent", tool_name=tool_name, args={}
    )

    assert result.decision == expected_decision
