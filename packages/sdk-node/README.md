# @enforra/sdk-node

Node.js SDK wrapper for enforcing Enforra policy decisions around tool calls.

## Installation

```bash
npm install @enforra/sdk-node
```

The package is an ES module: use `import`. From Node.js 20.19 on, `require()` works too.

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

Then ask Enforra before every tool call. Save this as `agent.mjs` and run `node agent.mjs`:

```js
import { createEnforraClient } from "@enforra/sdk-node";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  auditPath: ".enforra/audit.jsonl"
});

const result = await enforra.enforceToolCall({
  agent: "support-agent",
  tool: "stripe.refund",
  args: { amount: 20 },
  execute: async () => ({ status: "succeeded" })
});

console.log(result.decision, result.executed); // allow true
```

`enforceToolCall` does not throw when a call is blocked or needs approval. Look at `result.executed` and `result.decision`.

### Hash-Chain Audit

For tamper-evident local audit logs. Start with a new file: Enforra does not add a hash chain to a log that already has events without one, and then no tool runs.

```js
const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  auditPath: ".enforra/audit-chain.jsonl",
  auditIntegrity: "hash_chain"
});
```

See [Audit Integrity](https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md) for more details.
