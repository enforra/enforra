# Guardrails for LangGraph.js tools in Node.js

A support agent asks for two refunds. Enforra lets the $20 refund run and stops the $5,000 refund for approval before the payment callback runs.

```text
refund_customer {"amount":20}
  $20.00 refunded
refund_customer {"amount":5000}
  Stopped by Enforra: require_approval, matched policy ask-before-large-refunds
```

## Run it

Use Node.js 20 or newer. You need no API key. A real graph passes the scripted model's calls to a `ToolNode` and returns the tool responses to the model. No money moves.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/langgraph-node
npm install
npx tsc --noEmit
npm start
```

## How it works

The [tool](src/index.ts) calls `enforceToolCall` with the amount before doing any work. The first rule in [policy.yaml](policy.yaml) allows refunds up to and including $50. The next rule asks for approval for any other refund.

Only the callback records a payment in the local array. The example checks that the array contains just `20`. If a callback ran but returned an error, the tool warns against repeating the refund. You can inspect the decisions in `.enforra/audit.jsonl`.

To test the policy, including the $50 and $50.01 cases, run this from the example folder.

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```
