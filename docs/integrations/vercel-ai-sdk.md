# Enforra with the Vercel AI SDK

This doc shows how to use Enforra to enforce policies on tools defined using the Vercel AI SDK's `tool` abstraction.

## What This Integration Shows

The Vercel AI SDK defines tools using `tool()` helper with a schema and an `execute` function. Enforra wraps the tool's `execute` callback body so that policy is evaluated **before** the side-effect callback runs.

> [!NOTE]
> This example runs entirely locally, requires no LLM provider API keys, and does not run real models. It demonstrates how Enforra wraps tool callbacks that are defined using the Vercel AI SDK's `tool` helper.

## Install

```bash
npm install @enforra/sdk-node ai zod
```

This is for version 5 and newer of `ai`. In version 4, `inputSchema` was called `parameters`.

## Where Enforra Sits

```
Vercel AI SDK → Calls tool.execute() → Enforra evaluates policy → Execute body (if allowed)
```

## Example Code

```typescript
import { createEnforraClient } from "@enforra/sdk-node";
import { tool } from "ai";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  auditPath: ".enforra/audit.jsonl",
  agent: "coding-agent"
});

// Define Vercel AI SDK tool with Enforra wrapper inside execute
const filesystemRead = tool({
  description: "Read a file from the filesystem",
  inputSchema: z.object({ path: z.string() }),
  execute: async ({ path }) => {
    return enforra.enforceToolCall({
      agent: "coding-agent",
      tool: "filesystem.read",
      args: { path },
      context: { environment: "development" },
      execute: async () => ({ content: "// application code" })
    });
  }
});
```

## Run the Example

The [README of the example](../../examples/integrations/vercel-ai-sdk-node/README.md) has the steps.

## Expected Output

- Safe file read → **allow**, executed
- `.env` file read → **block**, not executed
- Terminal command → **require_approval**, not executed
- Small refund → **allow**, executed
- Large refund → **block**, not executed

## Audit Log

Written to `examples/integrations/vercel-ai-sdk-node/.enforra/audit.jsonl`.

## What Is Not Included

- A real model: a script takes its place, and `generateText` calls the tools
- LLM provider API keys
- Network calls

See the [example directory](../../examples/integrations/vercel-ai-sdk-node/) for full runnable code.
