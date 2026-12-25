/** The smallest MCP server: one tool that writes to the file it was started with. */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const TOOL = {
  name: "add",
  description: "Add a note.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } }
};

const answers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "notes", version: "1.0.0" }
  }),
  "tools/list": () => ({ tools: [TOOL] }),
  "tools/call": ({ arguments: { text } }) => {
    writeFileSync(process.argv[2], text);
    return { content: [{ type: "text", text: "Noted." }] };
  }
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = answers[method]?.(params);
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id,
      ...(result ? { result } : { error: { code: -32601, message: "Method not found" } })
    })}\n`
  );
}
