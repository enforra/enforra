# Guardrails for MCP tools in Python

A local MCP client asks the server to refund $20 and then $5,000. The tool simulates a payment, so no money moves. Enforra checks both requests before the tool body runs.

```text
The client calls refund_customer with {'amount': 20}
  $20.00 refunded

The client calls refund_customer with {'amount': 5000}
  Stopped by Enforra: require_approval, matched policy ask-before-large-refunds
```

## Run it

Use Python 3.12. You don't need an API key or a running server.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/mcp-python
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python example.py
```

On Windows, use `python -m venv .venv` and activate it in PowerShell with `.venv\Scripts\Activate.ps1`.

## How it works

[example.py](example.py) starts [server.py](server.py) with the same Python interpreter and talks to it over standard input and output. Only the client prints the results.

In the server, put `@enforra.tool(...)` directly above the function and `@mcp.tool()` above that. This order lets MCP register the checked function. The tool name must match the name in [policy.yaml](policy.yaml).

The first rule allows refunds up to $50. The second stops larger refunds and returns the reason to the client. Your application handles the approval process. See the [refund approval demo](../../quickstart/refund-approval/README.md) for an interactive example.

Check the decisions in `.enforra/audit.jsonl` next to the server. To test the rules separately with Node.js, run:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```
