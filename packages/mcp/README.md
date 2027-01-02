# @enforra/mcp

Guardrails for the tools of your MCP server: a policy decides about each call before the tool runs. It allows the call, blocks it, or asks for a person.

Everything happens inside of your server. Nothing is sent anywhere, and your application still runs the tool.

## Usage

Write down what an agent may do:

```yaml
# policy.yaml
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

  - id: approve-other-refunds
    match:
      tool: refund_customer
    decision: require_approval
```

Then put `guardMcpTool` around the tool. This is a whole server, made with version 2 of the official MCP SDK:

```bash
npm install @enforra/mcp @enforra/sdk-node @modelcontextprotocol/server zod
```

Save this as `server.mts`, and start it with `npx tsx server.mts`:

```typescript
import { guardMcpTool } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml"
});

// Guard the tool: `execute` only runs when the policy allows the call.
const refundCustomer = guardMcpTool(enforra, {
  agent: "support-agent",
  tool: "refund_customer",
  // What your application knows, and not the model. It can also be a function of the arguments.
  context: { environment: process.env.NODE_ENV ?? "development" },
  execute: async ({ amount }: { amount: number }) => {
    // Your actual tool logic here
    return `$${amount.toFixed(2)} refunded`;
  }
});

const server = new McpServer({ name: "shop", version: "1.0.0" });
server.registerTool(
  "refund_customer",
  {
    description: "Refund an amount in dollars to the customer.",
    inputSchema: z.object({ amount: z.number() })
  },
  // It answers with a normal MCP result: { isError: boolean, content: [{ type: "text", text: string }] }
  refundCustomer
);

await server.connect(new StdioServerTransport());
```

### Guard every tool on a server

To check all tools on a server in one line—so no newly added tool can be left unchecked—call `guardMcpServer` right after `new McpServer(...)`:

```typescript
import { guardMcpServer } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  agent: "support-agent"
});

const server = guardMcpServer(enforra, new McpServer({ name: "shop", version: "1.0.0" }), {
  context: { environment: process.env.NODE_ENV ?? "development" }
});

// Every tool registered afterwards (via `registerTool`, v1's `tool`, or `tool.update({ callback })`) is checked.
server.registerTool(
  "refund_customer",
  { inputSchema: z.object({ amount: z.number() }) },
  async ({ amount }: { amount: number }) => ({
    content: [{ type: "text", text: `$${amount.toFixed(2)} refunded` }]
  })
);
```

`guardMcpServer` returns the server with its original TypeScript type, uses each tool's name in policy rules, and fails closed: it throws if tools were already registered before it was called or if `experimental.tasks.registerToolTask` is called (task tools are not yet supported).

## Decisions

| Decision           | The tool runs | What the agent reads               |
| ------------------ | ------------- | ---------------------------------- |
| `allow`            | yes           | the answer of the tool             |
| `log_only`         | yes           | the answer of the tool             |
| `block`            | no            | that the policy blocks it, and why |
| `require_approval` | no            | that it needs an approval first    |

`require_approval` only stops the call and writes it down. Asking a person is the job of your application, and the [refund demo](https://github.com/enforra/enforra/tree/main/examples/quickstart/refund-approval) shows one way.

## What it is not

It is no MCP gateway or proxy, no sign-in and no hosted approval system.

More: [the guide](https://github.com/enforra/enforra/blob/main/docs/mcp.md), and an [example with a real server and a real client](https://github.com/enforra/enforra/tree/main/examples/integrations/mcp-node).
