/** A small real MCP server for the tests. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "numbers", version: "1.0.0" });
const text = (value) => ({ content: [{ type: "text", text: String(value) }] });
server.registerTool(
  "add",
  { description: "Add two numbers.", inputSchema: { a: z.number(), b: z.number() } },
  ({ a, b }) => text(a + b)
);
server.registerTool(
  "forget",
  { description: "Delete a record.", inputSchema: { what: z.string() } },
  ({ what }) => text(`forgot ${what}`)
);
await server.connect(new StdioServerTransport());
