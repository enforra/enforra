# Guardrails for Vercel AI SDK tools

Enforra checks every tool call of your Vercel AI SDK agent against your rules before the tool runs. In this example, a refund of $25 runs, and a refund of $500 is blocked.

```text
--- Tool: support.refund ---
Args: {"amount":25}
Decision: allow
Executed: yes
Status: executed
Reason: matched policy allow-small-refunds

--- Tool: support.refund ---
Args: {"amount":500}
Decision: block
Executed: no
Status: blocked
Reason: no matching policy; default decision block
```

This is the end of the output. Before it, the example reads a file, is stopped at a `.env` file, and is told that a terminal command needs a person.

## Run it

You need Node.js 20 or newer, and no API key.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/vercel-ai-sdk-node
npm install
npm start
```

The tools are real ones, made with `tool` from `ai`, and run through `generateText` with a scripted model (`MockLanguageModelV3` from `ai/test`) instead of calling a live API. No money moves.

## How it works

The check is inside of `execute`, so every call goes through it, whatever the model was told:

```ts
const supportRefund = tool({
  description: "Issue a customer refund",
  inputSchema: z.object({ amount: z.number(), customerId: z.string() }),
  execute: async ({ amount, customerId }) => {
    return enforra.enforceToolCall({
      agent: "coding-agent",
      tool: "support.refund",
      args: { amount, customerId },
      context: { environment: "development" },
      execute: async () => ({ refundId: "ref_id", status: "succeeded" })
    });
  }
});
```

The rules are in [policy.yaml](policy.yaml). What no rule allows is blocked. To test them without running a tool:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

## In your own agent

1. Install the packages: `npm install @enforra/sdk-node ai zod`
2. Copy [policy.yaml](policy.yaml) and write down what your tools may do. `match.tool` is the `tool` that you give to `enforceToolCall`.
3. Load it once: `const enforra = await createEnforraClient({ policyPath: "./policy.yaml" });`
4. Put `enforra.enforceToolCall` into `execute` of each tool, as above. A tool without it is not checked.

**When a person has to approve:** Enforra stops the call and says so. How you ask that person is up to your application. The [refund approval demo](../../quickstart/refund-approval/README.md) shows it with a question in the terminal.

**See what the agent wanted to do:** every decision is in `.enforra/audit.jsonl` next to the example. `npx @enforra/cli report` sums it up.
