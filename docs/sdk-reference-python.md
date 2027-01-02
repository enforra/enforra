# Python SDK Reference

The Python SDK is a local enforcement wrapper around the tools of your application. It runs on your machine and makes no network calls. It is the package `enforra` on PyPI. The reference for Node.js is [here](sdk-reference.md).

```python
from enforra import EnforraClient
```

## Install

```bash
pip install enforra
```

You need Python 3.10 or newer.

The examples on this page use this policy. Save it as `policy.yaml`:

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-read
    match:
      tool: files.read
    decision: allow
  - id: log-search
    match:
      tool: web.search
    decision: log_only
  - id: approve-refund
    match:
      tool: stripe.refund
    decision: require_approval
```

A tool that no rule names gets `defaults.decision`, which is `block` here.

## `EnforraClient`

```python
client = EnforraClient(
    policy_path="policy.yaml",
    audit_path=".enforra/audit.jsonl",
    agent="support-agent",
)
```

All arguments are keyword arguments. The client needs either `policy_path` or `policy`. With both, or with none, it raises a `ValueError`.

- `policy_path`: path to a local YAML policy file. The file is read once, when you create the client. A file that is not valid raises a `ValueError` that names the mistake.
- `policy`: the rules themselves, as a dict or as a text in YAML, for example when they come from a database or a test. They are checked like those of a file, and copied: a change to the dict later does not reach the client. `client.policy_path` is then `None`.
- `audit_path`: path of the JSONL audit log. Optional. Defaults to `.enforra/audit.jsonl`.
- `agent`: name of the agent. Optional. It is the agent for every call that names none itself.
- `audit_integrity`, from version 0.7.0: `"none"`, which is the default, or `"hash_chain"`. Then every event in the audit log also holds the hash of the one before it, so that a later change shows. Start with a new log file. [Audit integrity](audit-integrity.md) explains it.

```python
refunds_only = EnforraClient(
    policy={
        "version": 1,
        "policies": [
            {
                "id": "allow-small-refunds",
                "match": {"tool": "stripe.refund"},
                "conditions": [{"field": "args.amount", "operator": "lte", "value": 50}],
                "decision": "allow",
            }
        ],
    },
    agent="support-agent",
)
```

## `run_tool`

```python
result = client.run_tool(
    tool_name="files.read",
    args={"path": "README.md"},
    handler=lambda: open("README.md").read(),
    context={"environment": "production"},
)
```

All arguments are keyword arguments.

- `tool_name`: name of the tool. The rules of the policy match it.
- `args`: the arguments of the tool, as a dict. Rules can look at them with `args.<name>`. They are redacted in the audit log.
- `handler`: a function without arguments that runs the tool. Enforra calls it only when the decision is `allow` or `log_only`.
- `context`: optional dict with more about the call, such as the environment. Rules can look at it with `context.<name>`. It is redacted in the audit log.
- `agent`: optional. The agent for this call. It wins over the `agent` of the client.

`run_tool` gives back a `ToolExecutionResult`.

## `arun_tool`

For a tool that is an `async` function. It takes the same arguments as `run_tool` and gives back the same result, but it waits until the tool is done.

```python
async def refund_customer(amount: float) -> str:
    call = await client.arun_tool(
        tool_name="refund_customer",
        args={"amount": amount},
        handler=lambda: pay_back(amount),
    )
    return call.result if call.ok else f"Stopped by Enforra: {call.decision}, {call.reason}"
```

- The second event is written to the audit log when the tool is done, and not when it has started.
- `handler` is a function, as with `run_tool`. `handler=pay_back(20)` without the `lambda` raises a `TypeError`, and nothing is written to the log.
- A timeout such as `asyncio.wait_for` ends the tool with a `CancelledError`. It is written to the log as `failed`, and then raised again.
- Many calls can wait at the same time, for example with `asyncio.gather`. The policy and the log file are read and written without `async`, which takes a moment for each call.

Everything else on this page is the same for both.

## `tool`

A decorator for a function. It uses `run_tool`, takes the arguments from the function, and hides nothing from the rules:

```python
@client.tool("stripe.refund")
def refund_customer(amount: float, customer_id: str) -> str:
    return pay_back(amount, customer_id)
```

- `name`: what the rules call the tool. Without it, the name of the function.
- `when_stopped`: a function that gets [the result](#the-result) of a call that was stopped, and returns the answer for the caller.

What the caller gets:

- **The call ran:** what the function returns. If the function raises an error, the caller gets this error.
- **The call was stopped:** `ToolCallStopped`, with the result in its field `call`, or the answer of `when_stopped`.
- **The function ran, but the audit log could not be written:** what the function returns, and a `RuntimeWarning`.

`async` functions and functions with `*args` or `**kwargs` raise a `TypeError` when you decorate them. There is no `context`. A tool that needs it calls `run_tool`.

## The result

| Field                | Meaning                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`                 | `True` when the tool ran and nothing went wrong. It is also `False` when the tool ran but the audit log could not be written.             |
| `decision`           | What the policy decided: `allow`, `log_only`, `require_approval` or `block`. In observe mode, this is the decision that counts (`allow`). |
| `status`             | What happened: `executed`, `logged`, `blocked`, `pending_approval` or `failed`.                                                           |
| `reason`             | A sentence that says why, such as which policy matched.                                                                                   |
| `tool_name`          | The tool of the call.                                                                                                                     |
| `agent`              | The agent of the call.                                                                                                                    |
| `executed`           | `True` when the handler was called.                                                                                                       |
| `result`             | What the handler gave back. `None` when it did not run.                                                                                   |
| `error`              | The message of the error, when the tool raised one or the audit log could not be written. Otherwise `None`.                               |
| `observed_decision`  | What the policy would have decided. It differs from `decision` only in observe mode.                                                      |
| `effective_decision` | The same as `decision`.                                                                                                                   |
| `enforcement_mode`   | `enforce`, or `observe` when the policy has `mode: observe` or `observe_only: true`.                                                      |
| `observe_mode`       | `True` in observe mode.                                                                                                                   |
| `shadow`             | `True` in observe mode. The same as `observe_mode`.                                                                                       |
| `matched_policy_id`  | The `id` of the rule that matched, or `None` when the default decision applied.                                                           |
| `audit_failed`       | `True` when the event could not be written. See below.                                                                                    |

## Each decision

| Decision           | `ok`    | `executed` | `status`           | Audit events                  |
| ------------------ | ------- | ---------- | ------------------ | ----------------------------- |
| `allow`            | `True`  | `True`     | `executed`         | `decision_logged`, `executed` |
| `log_only`         | `True`  | `True`     | `logged`           | `decision_logged`, `logged`   |
| `require_approval` | `False` | `False`    | `pending_approval` | `pending_approval`            |
| `block`            | `False` | `False`    | `blocked`          | `blocked`                     |

### `allow`

```python
result = client.run_tool(
    tool_name="files.read",
    args={"path": "README.md"},
    handler=lambda: "contents",
    agent="support-agent",
)
print(result.ok, result.executed, result.status, result.result)  # True True executed contents
```

### `log_only`

The tool runs, and the audit log marks the call.

```python
result = client.run_tool(
    tool_name="web.search",
    args={"query": "refund policy"},
    handler=lambda: ["hit"],
    agent="support-agent",
)
print(result.ok, result.executed, result.status)  # True True logged
```

### `require_approval`

The handler does not run. The application decides how to ask a person.

```python
result = client.run_tool(
    tool_name="stripe.refund",
    args={"amount": 75},
    handler=lambda: "refunded",
    agent="support-agent",
)
print(result.ok, result.executed, result.status)  # False False pending_approval
```

The OSS runtime does not complete an approval workflow.

### `block`

The handler does not run.

```python
result = client.run_tool(
    tool_name="db.drop",
    args={},
    handler=lambda: "dropped",
    agent="support-agent",
)
print(result.ok, result.executed, result.status)  # False False blocked
```

## When something goes wrong

`run_tool` does not raise an error of your tool. Look at the result.

**The tool raises an error.** The error is written to the audit log, and the result has `ok=False`, `executed=True`, `status="failed"` and the message in `error`.

```python
def broken():
    raise RuntimeError("disk full")

result = client.run_tool(
    tool_name="files.read", args={}, handler=broken, agent="support-agent"
)
print(result.ok, result.executed, result.status, result.error)  # False True failed disk full
```

A `KeyboardInterrupt` or another error that is no `Exception`, such as the `CancelledError` of a timeout, is written to the log, and then raised again.

**The audit log cannot be written.** `audit_failed` is `True`, `ok` is `False` and `error` has the message. For a tool that is allowed, the event is written before the handler runs. When that fails, the handler does not run: `status="failed"` and `executed=False`, and `reason` says so, for example `matched policy allow-small-refunds, but the tool did not run, because the audit log could not be written`. The message of the error itself stays in `error`, because it can name a folder of your server. When the event after the tool cannot be written, the tool has run all the same (`executed=True`), so do not run it again.

**No agent is named.** When neither the client nor the call has an `agent`, `run_tool` raises a `ValueError`: `agent must be provided on the client or per run_tool call`. The policy is not evaluated, and the handler does not run.

**The handler is an `async` function.** `run_tool` does not wait for it. It gives a `RuntimeWarning`, and the tool only runs when you await `result.result`. The audit log cannot say how it ended. Use [`arun_tool`](#arun_tool), which waits. In a program without a running event loop, `asyncio.run(...)` inside the handler helps too. Inside an agent a loop is often running, and then it ends with `asyncio.run() cannot be called from a running event loop`.

## `verify_audit_log`

```python
from enforra import verify_audit_log

result = verify_audit_log(".enforra/audit.jsonl")
print(result.valid, result.events_checked, result.first_invalid_line, result.reason)
# False 3 4 audit event hash mismatch
```

Checks a log that was written with `audit_integrity="hash_chain"`, by Python or by Node.js. It raises no error: for a file that is not there, `valid` is `False` and `reason` says why.

- `valid`: whether the chain is whole.
- `events_checked`: how many events are in order. With a fault, these are the events before it.
- `first_invalid_line`: the first line that is wrong, counted from 1 without empty lines. `None` when there is none.
- `reason`: what is wrong, or `None`.

Events that somebody cut off at the end do not show, because what is left is still a whole chain.

## Observe mode

With `mode: observe` or `observe_only: true` in the policy, a `block` or `require_approval` is not enforced: the tool runs. `decision` is then `allow`, `observed_decision` is what the policy would have said, and `enforcement_mode`, `observe_mode` and `shadow` tell that the call ran in observe mode.
