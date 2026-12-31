/**
 * Guardrails for MCP tools: Enforra checks every call before the tool of this server runs.
 *
 * The server and the client are those of the official MCP SDK. Both run in this one program, and a loop takes the
 * place of the agent. So this needs no model, no API key and no network.
 */

import { fileURLToPath } from "node:url";
import { guardMcpTool } from "@enforra/mcp";
import { createEnforraClient } from "@enforra/sdk-node";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: fileURLToPath(new URL("../policy.yaml", import.meta.url)),
  auditPath: fileURLToPath(new URL("../.enforra/audit.jsonl", import.meta.url))
});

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

const agent = new Client({ name: "agent", version: "1.0.0" });
const [agentSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
await agent.connect(agentSide);

for (const amount of [20, 5000]) {
  const call = { name: "refund_customer", arguments: { amount } };
  console.log(`\nThe agent calls ${call.name} with ${JSON.stringify(call.arguments)}`);

  const { content } = await agent.callTool(call);
  for (const part of content) {
    console.log(`  ${part.type === "text" ? part.text : part.type}`);
  }
}

await agent.close();
