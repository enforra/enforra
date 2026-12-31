# Guardrails for MCP tools

Enforra checks every call to a tool of your MCP server against your rules before the tool runs. In this example, an agent refunds $20 on its own, and a refund of $5,000 is stopped because a person has to approve it.

```text
The agent calls refund_customer with {"amount":20}
  $20.00 refunded

The agent calls refund_customer with {"amount":5000}
  Requires approval: matched policy ask-before-large-refunds
```

## Run it

You need Node.js 20 or newer, and no API key.

```bash
git clone https://github.com/enforra/enforra
cd enforra/examples/integrations/mcp-node
npm install
npm start
```

The server and the client are the real ones from version 2 of the official MCP SDK, `@modelcontextprotocol/server` and `@modelcontextprotocol/client`. Both run in one program here, and a loop takes the place of the agent. No money moves.

## How it works

`guardMcpTool` goes around what the tool does. The rest of the server stays as it is:

```ts
const refundCustomer = guardMcpTool(enforra, {
  agent: "support-agent",
  tool: "refund_customer",
  // Only runs when policy.yaml allows it. In your server, this calls the payment provider.
  execute: ({ amount }: { amount: number }) => `$${amount.toFixed(2)} refunded`
});

const server = new McpServer({ name: "shop", version: "1.0.0" });
server.registerTool(
  "refund_customer",
  {
    description: "Refund an amount in dollars to the customer.",
    inputSchema: z.object({ amount: z.number() })
  },
  // This is a normal MCP result. TypeScript only accepts it as a plain object, so it is copied into one.
  async (args) => ({ ...(await refundCustomer(args)) })
);
```

When a call is stopped, the agent gets a normal MCP answer with `isError: true` and the reason. So it knows why nothing happened, and can go on.

The rules are in [policy.yaml](policy.yaml). A tool that no rule names is blocked:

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

## In your own server

1. Install the packages: `npm install @enforra/mcp @enforra/sdk-node`
2. Copy [policy.yaml](policy.yaml) and write down what your tools may do. `match.tool` is the `tool` that you give to `guardMcpTool`.
3. Load it once: `const enforra = await createEnforraClient({ policyPath: "./policy.yaml" });`
4. Put `guardMcpTool` around what each tool does, as above. A tool without it is not checked.

**With a real client:** connect your server to `StdioServerTransport` from `@modelcontextprotocol/server/stdio`, or to another transport of the SDK. The check stays the same. It also works with version 1, `@modelcontextprotocol/sdk`.

**A server that is not yours:** Enforra is not a proxy between client and server. But you can make the same check in your agent, around the call:

```ts
const result = await enforra.enforceToolCall({
  agent: "support-agent",
  tool: call.name,
  args: call.arguments,
  execute: () => client.callTool(call)
});
```

**When a person has to approve:** Enforra stops the call and says so. How you ask that person is up to your application. The [refund approval demo](../../quickstart/refund-approval/README.md) shows it with a question in the terminal.

**Test your rules** without running a tool:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```

**See what the agent wanted to do:** every decision is in `.enforra/audit.jsonl` next to the example. `npx @enforra/cli report` sums it up.

There are more examples with files, a terminal and GitHub in [examples/mcp](../../mcp). They run inside of this repository.
