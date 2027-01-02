# enforra

Local-first Python SDK for Enforra OSS.

## Install

```bash
pip install enforra
```

You need Python 3.10 or newer.

### Local Development / Contributors

To install from source for local development and testing:

```bash
python3 -m pip install -e ".[dev]"
```

## Usage

Write down what your agent may do:

```yaml
# policy.yaml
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

  - id: approve-other-refunds
    match:
      tool: stripe.refund
    decision: require_approval
```

Then ask Enforra before every tool call:

```python
from enforra import EnforraClient

client = EnforraClient(
    policy_path="policy.yaml",
    audit_path=".enforra/audit.jsonl",
    agent="support-agent",
)

result = client.run_tool(
    tool_name="stripe.refund",
    args={"amount": 75, "customer_id": "cus_123"},
    handler=lambda: {"refund_id": "ref_123", "status": "succeeded"},
    context={"environment": "production"},
)

print(result.decision, result.executed)  # require_approval False
```

For every argument and every field of the result, see the [Python SDK reference](https://github.com/enforra/enforra/blob/main/docs/sdk-reference-python.md).

## One line for each tool

From version 0.6.0. With the decorator, you do not write the arguments down a second time. The rules see all of them by their names, also those with a default value:

```python
from enforra import ToolCallStopped


@client.tool("stripe.refund")
def refund_customer(amount: float, customer_id: str) -> str:
    return pay_back(amount, customer_id)


try:
    refund_customer(75, "cus_123")
except ToolCallStopped as stopped:
    print(stopped.call.decision, stopped.call.reason)  # require_approval matched policy approve-other-refunds
```

Without a name, as in `@client.tool()`, the rules know the tool by the name of the function.

In an agent, the model has to read why nothing happened. So give it an answer in place of the exception:

```python
@client.tool("stripe.refund", when_stopped=lambda call: f"Stopped: {call.decision}, {call.reason}")
def refund_customer(amount: float, customer_id: str) -> str:
    return pay_back(amount, customer_id)
```

The decorator of your framework stands above this one. `async` functions and functions with `*args` or `**kwargs` are refused. A tool that needs `context` calls `run_tool`.

## Features

- Load local YAML policies with `version: 1`, or give the client the rules as a dict or a text: `EnforraClient(policy={...})`
- Evaluate `allow`, `block`, `require_approval`, and `log_only`
- Support observe mode via `mode: observe` or `observe_only: true`
- Write local JSONL audit events with redacted args and context
- Provide a typed `EnforraClient.run_tool(...)` API, and `arun_tool(...)` for tools that are `async` functions

`run_tool` never raises an error of your tool. Look at `result.ok`, `result.executed` and `result.error`. If the audit log cannot be written, `result.audit_failed` is true. Together with `result.executed`, the tool has run all the same, so do not simply run it again.

`run_tool` does not wait for async functions. With one, it warns, and the tool only runs when you await `result.result`.

For a tool that is an `async` function, use `arun_tool`. It takes the same arguments and waits until the tool is done:

```python
result = await client.arun_tool(
    tool_name="stripe.refund",
    args={"amount": 20},
    handler=lambda: pay_back(20),
)
```

## Test a Policy

Write down which decision you expect for which call, and try the policy with these cases. No tool runs, and Node.js is not needed:

```bash
python -m enforra test --policy policy.yaml --cases policy-cases.yaml
```

```yaml
# policy-cases.yaml
version: 1
cases:
  - name: small refund is allowed
    input:
      agent: support-agent
      tool: stripe.refund
      args:
        amount: 20
    expect:
      decision: allow
```

The command ends with 0 when all cases pass, and with 1 when a case fails or a file has a mistake. So it can stop a build in CI. [Policy testing](https://github.com/enforra/enforra/blob/main/docs/policy-testing.md) explains the file with the cases and the output.

## Verify an Audit Log

When the client writes a hash chain (`audit_integrity="hash_chain"`), check the log from the terminal without Node.js:

```bash
python -m enforra audit verify
python -m enforra audit verify --path .enforra/audit.jsonl
python -m enforra audit verify --json
```

The command exits with 0 when the log is whole and 1 otherwise. See [Audit integrity](https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md).

## Supported Policy Fields

- `version`
- `mode`
- `observe_only`
- `defaults.decision`
- `policies[].id`
- `policies[].priority`
- `policies[].match.agent`
- `policies[].match.tool`
- `policies[].decision`
- `policies[].conditions`

A policy with a misspelled or unknown field does not load. See [the policy language](https://github.com/enforra/enforra/blob/main/docs/policy-language.md).

## Supported Condition Operators

- `eq`
- `neq`
- `gt`
- `gte`
- `lt`
- `lte`
- `contains` and `not_contains`, for a part of a text
- `starts_with` and `ends_with`, for its start and its end
- `includes` and `not_includes`, for an entry of a list

Conditions can be expressed as:

- A flat list where every condition must pass
- `all` groups
- `any` groups
- Combined `all` and `any` groups

## Observe Mode

In observe mode, matched `block` and `require_approval` decisions are shadowed to an effective
decision of `allow`. The audit log includes:

- `enforcement_mode`
- `observed_decision`
- `effective_decision`
- `shadow`
- `observe_mode`

## Development

```bash
python3 -m mypy src
python3 -m pytest
```
