# Model Context Protocol (MCP) Integration

Enforra MCP support wraps MCP tool handlers and enforces local policies before tool execution.

## Architectural Overview

> [!IMPORTANT]
> **Enforra is not an MCP gateway or proxy.**
> It does not sit between the client and the server as an intermediary, nor does it intercept network traffic or handle authentication/transport.

Instead, `@enforra/mcp` provides lightweight helpers to **wrap MCP tool handlers inside the application/server**. The host application continues to own the execution, configuration, and transport (e.g., STDIO, SSE) of the MCP server.

```mermaid
graph TD
    Client[AI Client / Host] -->|Call Tool| Server[Your MCP Server]
    subgraph Server [Your MCP Server]
        Handler[Guarded Tool Handler] -->|1. Evaluate Policy| Enforra[Enforra SDK]
        Enforra -->|2. Allow / Block Decision| Handler
        Handler -->|"3. Run logic (if allowed)"| ActualTool[Actual Tool Implementation]
    end
```

## Key Behavior

1. **Local Guarding**: Policy evaluation runs locally before your tool handler executes.
2. **Execution Ownership**: Your application/server still runs the tool handler logic. Enforra does not execute tools remotely.
3. **Decisions**:
   - `allow`: Executes the handler.
   - `log_only`: Executes the handler and logs the call.
   - `block`: Prevents execution and returns a structured block response.
   - `require_approval`: Does not execute the handler. In Enforra OSS, this only marks the decision in the audit log and in the returned result. It does not trigger a hosted approval workflow.
4. **Structured Output**: Returns a result object containing standardized MCP `content` and `isError` properties, allowing you to return the result directly as a tool response or convert it easily. Pictures, sounds, resources, `structuredContent` and `_meta` of your handler are passed on unchanged.
5. **Audit Failure**: If the handler ran but its audit event could not be written, the result has `auditFailed: true` and says in its text that the tool ran and must not be run again. The answer of the handler is still in `data` and `content`.
6. **Answers That Are Not MCP Results**: A `BigInt` in the answer is written as text with the same digits. A function or a symbol becomes an empty text. If the answer cannot be written as text at all, such as an object that contains itself, the result stays `ok: true` and its text says that the tool ran, what the problem is, and that it must not be run again. The original answer is still in `data`. When it cannot be written as JSON, as with a `BigInt`, only your own code sees `data`, and it is not sent to the agent.

## Usage Example

This is a whole MCP server with one tool, made with version 2 of the official MCP SDK. The [example](../examples/integrations/mcp-node/README.md) has such a server, a client that calls it, and the [policy.yaml](../examples/integrations/mcp-node/policy.yaml) for it.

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

### Guarding a whole server with `guardMcpServer`

When a server has many tools, calling `guardMcpTool` for each one is easy to forget when a new tool is added. `guardMcpServer` guards every tool registered on the server in one line:

```typescript
import { guardMcpServer } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  agent: "support-agent"
});

// Call right after `new McpServer(...)`, before registering any tools.
const server = guardMcpServer(enforra, new McpServer({ name: "shop", version: "1.0.0" }), {
  // Optional: overrides the client's agent and provides static or per-call context.
  context: { environment: process.env.NODE_ENV ?? "development" }
});

// From here on, every tool registered on `server` is checked using its tool name.
server.registerTool(
  "refund_customer",
  {
    description: "Refund an amount in dollars to the customer.",
    inputSchema: z.object({ amount: z.number() })
  },
  async ({ amount }: { amount: number }) => ({
    content: [{ type: "text", text: `$${amount.toFixed(2)} refunded` }]
  })
);

await server.connect(new StdioServerTransport());
```

Key details:

- **SDK v1 and v2**: Wraps `registerTool(...)` in both SDK versions and the legacy `tool(...)` method in v1, without adding a dependency on the MCP SDK.
- **Updates stay guarded**: Replacing a handler later via `tool.update({ callback })` wraps the new callback as well, and renaming via `tool.update({ name })` updates the policy tool name.
- **Fail closed**: Throws if tools are already registered on the server (so call `guardMcpServer` right after `new McpServer(...)`), if the last argument to `registerTool`/`tool` is not a function, or if `experimental.tasks.registerToolTask(...)` is called (task tools bypass `registerTool` in SDK v1 and are not yet supported).
- **Types preserved**: Returns the server with its original TypeScript type so inferred tool argument types stay intact.
- **Shared options**: The optional third argument accepts `{ agent, context }` with the same semantics as `wrapMcpTool` (`context` can be a static object or a `(args, call) => ...` function).

### Wrapping with `wrapMcpTool`

`wrapMcpTool` does the same, and its options have other names. You can leave out the agent. It then takes the one of the client:

```typescript
import { wrapMcpTool } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  agent: "support-agent" // for every tool that names none itself
});

const refundCustomer = wrapMcpTool(enforra, {
  toolName: "refund_customer",
  handler: async ({ amount }: { amount: number }) => `$${amount.toFixed(2)} refunded`
});
```

### Who is calling

The MCP SDK knows more about a call than its arguments, such as who is signed in. `context` and `execute` get it as their second argument, so a rule can look at it:

```typescript
import { guardMcpTool } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";
import type { ServerContext } from "@modelcontextprotocol/server";

const enforra = await createEnforraClient({ policyPath: "./policy.yaml" });

const refundCustomer = guardMcpTool(enforra, {
  agent: "support-agent",
  tool: "refund_customer",
  context: (_args, call: ServerContext) => ({ scopes: call.http?.authInfo?.scopes ?? [] }),
  execute: async ({ amount }: { amount: number }) => `$${amount.toFixed(2)} refunded`
});
```

## Real-world MCP examples

Start with the [server and client made with the official MCP SDK](../examples/integrations/mcp-node/README.md).

These examples have more tools and rules. They call the guarded handlers directly, without a server:

- [MCP Coding Agent](../examples/mcp/mcp-coding-agent)
- [MCP GitHub Agent](../examples/mcp/mcp-github-agent)
- [MCP Server Governance](../examples/mcp/mcp-server-governance)

For a detailed comparative breakdown, see the [MCP Examples Guide](mcp-examples.md).
