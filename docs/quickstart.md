# Quickstart

## In your own project

```bash
npm install @enforra/sdk-node
```

1. Write down what your agent may do. What no rule allows is blocked here:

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

2. Ask Enforra before every tool call. `execute` only runs when the policy says `allow` or `log_only`. Save this as `index.mjs` and start it with `node index.mjs`:

   ```ts
   import { createEnforraClient } from "@enforra/sdk-node";

   const enforra = await createEnforraClient({
     policyPath: "./policy.yaml",
     auditPath: ".enforra/audit.jsonl"
   });

   const result = await enforra.enforceToolCall({
     agent: "support-agent",
     tool: "stripe.refund",
     args: { customerId: "cus_123", amount: 20 },
     execute: async () => ({ refundId: "ref_123" })
   });

   console.log(result.decision, result.executed); // allow true
   ```

3. See what your agent wanted to do:

   ```bash
   npx @enforra/cli report
   ```

For Python, see the [README of the Python SDK](../packages/sdk-python/README.md). More about rules: [write your first policy](write-your-first-policy.md) and [the policy language](policy-language.md). To test them: [policy testing](policy-testing.md).

If a call runs unexpectedly or a tool never starts, see [Troubleshooting](troubleshooting.md).

## In this repository

```bash
pnpm install
pnpm build
pnpm test
pnpm demo:support-refund
```

Starter policies in `policies/starter` are examples. They are not required runtime configuration, and the SDK is not hardcoded to them. The SDK accepts any local YAML policy path that matches the policy schema.
