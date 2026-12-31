# Enforra with LangGraph

How to check the tool calls of a LangGraph agent before they run. To see it work first, start the [example](../../examples/integrations/langgraph-python/README.md). It needs no API key.

## Install

```bash
pip install enforra langgraph langchain-core
```

## Where Enforra sits

```text
LangGraph graph → ToolNode → your tool → Enforra reads the policy → the action (if allowed)
```

## Add it to a tool

The [policy.yaml](../../examples/integrations/langgraph-python/policy.yaml) of the example allows refunds of up to $50, and asks for a person above that.

```python
from langchain_core.tools import tool
from langgraph.prebuilt import ToolNode
from enforra import EnforraClient

enforra = EnforraClient(
    policy_path="policy.yaml",
    audit_path=".enforra/audit.jsonl",
    agent="support-agent",
)


@tool
def refund_customer(amount: float) -> str:
    """Refund an amount in dollars to the customer."""
    call = enforra.run_tool(
        tool_name="refund_customer",
        args={"amount": amount},
        handler=lambda: f"${amount:,.2f} refunded",  # your code, only runs when the policy allows it
    )
    if call.ok:
        return call.result
    if call.executed:
        return f"The refund ran into an error. Do not repeat it: {call.error}"
    return f"Stopped by Enforra: {call.decision}, {call.reason}"


# Use it like any other tool: in a ToolNode, and in bind_tools of your model.
tools = ToolNode([refund_customer])
```

`run_tool` does not wait for `async` functions. The [README of the SDK](../../packages/sdk-python/README.md) says what happens then.

## What happens with each decision

| Decision           | What the tool does                             | What the agent hears                  |
| ------------------ | ---------------------------------------------- | ------------------------------------- |
| `allow`            | It runs                                        | The result of the tool                |
| `log_only`         | It runs, and the log marks it for a later look | The result of the tool                |
| `require_approval` | It does not run                                | That a person has to approve, and why |
| `block`            | It does not run                                | That it was stopped, and why          |

Enforra does not ask a person by itself. After `require_approval`, your application asks, and runs the action after a yes. The [refund approval demo](../../examples/quickstart/refund-approval/README.md) shows how.

## Test the policy

This needs Node.js, and runs no tool:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

## Limits

- The example has no real model. A script asks for the refunds in its place.
- Only tools with this check are checked. Enforra does not find the other tools of your agent.
- This shows how the two work together. It is not an official integration of the framework.
