# An AI agent that asks before it refunds $5,000

This AI agent may refund up to $50 on its own. For more, Enforra stops the call before any money moves, and you say yes or no.

```text
$ node demo.js

AI agent wants to refund $20
  Enforra allows it
  $20 refunded

AI agent wants to refund $5,000
  Enforra stops it and asks you
  Approve? [y/N] n
  Nothing was refunded
```

## Run it

You need Node.js 20 or newer. A short script plays the agent and no money moves, so there is no model, no API key and no account.

```bash
git clone https://github.com/enforra/enforra &&
  cd enforra/examples/quickstart/refund-approval &&
  npm install && node demo.js
```

## The rules

[policy.yaml](policy.yaml) says what the agent may do. What no rule allows is blocked:

```yaml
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

  - id: ask-before-large-refunds
    match:
      tool: stripe.refund
    decision: require_approval
```

Change `50` to `10000` and run the demo again: now it asks nobody. Change `require_approval` to `block`, and nobody can say yes.

To test your rules without running anything:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

## The code

The refund is inside of `execute`, so it only runs when the rules allow it. This is the whole check in [demo.js](demo.js):

```js
const result = await enforra.enforceToolCall({
  agent: "support-agent",
  tool: "stripe.refund",
  args: { amount },
  execute: async () => refund(amount)
});

if (result.decision === "require_approval") {
  // The refund has not run. Ask a person, and run it yourself after a yes.
}
```

## In your own agent

- **You decide how a person is asked.** Here it is a question in the terminal. In your application, it can be a message, a button or a ticket. Enforra only stops the call and says that it needs a person.
- **No answer is a no.** The demo only refunds after a clear yes. Keep it that way.
- **Look at the log.** Every decision is in `.enforra/audit.jsonl`, the large refund as `pending_approval`. What the person answered is not in it, so write that down in your application if you need it later.
- **Do you use a framework?** There are examples for [LangGraph, the OpenAI Agents SDK, CrewAI, MCP and more](../../integrations/README.md).
