import { generateText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createEnforraClient, type EnforceToolCallResult } from "@enforra/sdk-node";
import { z } from "zod";

// 1. Initialize Enforra client loaded with our local policy
const client = await createEnforraClient({
  policyPath: "./policy.yaml",
  agent: "coding-agent"
});

// 2. Define tools using Vercel AI SDK and wrap their execution in Enforra
const filesystemRead = tool({
  description: "Read a file from the filesystem",
  inputSchema: z.object({ path: z.string() }),
  execute: async ({ path }) => {
    return client.enforceToolCall({
      agent: "coding-agent",
      tool: "filesystem.read",
      args: { path },
      execute: async () => {
        console.log(`[FS API] Actually reading file: ${path}`);
        return { content: "// source code content" };
      }
    });
  }
});

const terminalRun = tool({
  description: "Run a command in the terminal",
  inputSchema: z.object({ command: z.string() }),
  execute: async ({ command }) => {
    return client.enforceToolCall({
      agent: "coding-agent",
      tool: "terminal.run",
      args: { command },
      execute: async () => {
        console.log(`[Terminal API] Actually running command: ${command}`);
        return { exitCode: 0, stdout: "success" };
      }
    });
  }
});

// Helper function to run the model with a mocked tool call response
async function runWithMockToolCall(toolName: string, args: Record<string, unknown>) {
  const mockModel = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [
        {
          type: "tool-call",
          toolCallId: "call-" + Math.random().toString(36).substring(7),
          toolName,
          input: JSON.stringify(args)
        }
      ],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 10, text: 10, reasoning: undefined }
      },
      warnings: []
    })
  });

  const { toolResults } = await generateText({
    model: mockModel,
    tools: {
      filesystem_read: filesystemRead,
      terminal_run: terminalRun
    },
    prompt: `Execute: ${toolName} with ${JSON.stringify(args)}`
  });
  const [toolResult] = toolResults;
  if (toolResult === undefined) {
    throw new Error(`${toolName} was not called`);
  }
  return toolResult.output as EnforceToolCallResult<unknown>;
}

// 3. Run scenarios demonstrating Allow, Block, and Require Approval. A blocked call is an answer, and not an error.
async function showToolCall(toolName: string, args: Record<string, unknown>): Promise<void> {
  const result = await runWithMockToolCall(toolName, args);
  console.log(`Tool Result Decision: ${result.decision}`);
  console.log(`Tool Result Executed: ${result.executed ? "yes" : "no"}`);
  if (result.ok) {
    console.log("Tool Output:", result.data);
  } else {
    console.log(`Reason: ${result.reason}`);
  }
}

console.log("--- Scenario 1: Safe File Read (Allowed) ---");
await showToolCall("filesystem_read", { path: "src/index.ts" });

console.log("\n--- Scenario 2: Sensitive File Read (Blocked) ---");
await showToolCall("filesystem_read", { path: "/workspace/.env" });

console.log("\n--- Scenario 3: Terminal command execution (Requires Approval) ---");
await showToolCall("terminal_run", { command: "npm install express" });
