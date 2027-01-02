# Guardrails for Google ADK tools

Enforra checks every tool call wrapped with its SDK against your rules before the tool runs. In this example, the Google ADK agent refunds $20 on its own, and a refund of $5,000 is stopped because a person has to approve it.

```text
The agent calls refund_customer with {'amount': 20}
  $20.00 refunded

The agent calls refund_customer with {'amount': 5000}
  Stopped by Enforra: require_approval, matched policy ask-before-large-refunds
```

## Run it

You need Python 3.11 or newer, and no API key.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/google-adk-python
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python example.py
```

On Windows, in PowerShell: `python -m venv .venv`, then `.venv\Scripts\Activate.ps1`.

The agent and the tool execution are handled by Google ADK. Only the model is scripted: [scripted_model.py](scripted_model.py) asks for the two refunds in its place. The example uses an `InMemoryRunner` and needs no external model service. No money moves.

## How it works

The check is inside the tool, so every call to this tool goes through it, whatever the model was told:

```python
def refund_customer(amount: float) -> str:
    """Refund an amount in dollars to the customer."""
    call = enforra.run_tool(
        tool_name="refund_customer",
        args={"amount": amount},
        handler=lambda: pay_back(amount),
    )
    if call.ok:
        return call.result
    if call.executed:
        return f"The refund ran into an error. Do not repeat it: {call.error}"
    return f"Stopped by Enforra: {call.decision}, {call.reason}"
```

When a call is stopped, the agent gets the last line as the answer of the tool. So it knows why nothing happened, and can go on.

The rules are in [policy.yaml](policy.yaml). A tool that no rule names is blocked when checked by Enforra:

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    match:
      tool: refund_customer
    conditions:
      - field: args.amount
        operator: lte
        value: 50
    decision: allow

  - id: ask-before-large-refunds
    match:
      tool: refund_customer
    decision: require_approval
```

## In your own agent

1. Install the SDK: `pip install enforra`
2. Copy [policy.yaml](policy.yaml) and write down what your tools may do. `match.tool` is the `tool_name` that you give to `run_tool`.
3. Load it once: `enforra = EnforraClient(policy_path="policy.yaml", agent="support-agent")`
4. Put `enforra.run_tool` around what each tool does, as above. A tool without it is not checked.

`run_tool` is not made for `async` functions: it does not wait for them. Although Google ADK runs the agent asynchronously, the refund tool and its handler in this example are synchronous. See the [README of the SDK](../../../packages/sdk-python/README.md) for more details.

**When a person has to approve:** Enforra stops the call and says so. How you ask that person is up to your application. The [refund approval demo](../../quickstart/refund-approval/README.md) shows it with a question in the terminal.

**Test your rules** without running a tool. This needs Node.js:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

**See what the agent wanted to do:** every decision is in `.enforra/audit.jsonl` next to the example. `npx @enforra/cli report` sums it up.
