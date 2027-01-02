import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createEnforraClient } from "@enforra/sdk-node";
import { Agent, run, setTracingDisabled, tool } from "@openai/agents";
import { assistantMessage, functionCall, ScriptedModel } from "@openai/agents/testing";
import { z } from "zod";

setTracingDisabled(true);

const enforra = await createEnforraClient({
  policyPath: fileURLToPath(new URL("../policy.yaml", import.meta.url)),
  auditPath: fileURLToPath(new URL("../.enforra/audit.jsonl", import.meta.url)),
  agent: "support-agent"
});

const refunds: number[] = [];
const refundCustomer = tool({
  name: "refund_customer",
  description: "Refund an amount in dollars to the customer.",
  parameters: z.object({ amount: z.number() }),
  async execute({ amount }) {
    const call = await enforra.enforceToolCall({
      tool: "refund_customer",
      args: { amount },
      execute: async () => {
        // Only this callback would contact the payment provider.
        refunds.push(amount);
        return `$${amount.toFixed(2)} refunded`;
      }
    });
    if (call.ok) return call.data;
    if (call.executed) return "The refund ran into an error. Do not repeat it.";
    return `Stopped by Enforra: ${call.decision}, ${call.reason}`;
  }
});

const agent = new Agent({
  name: "Support agent",
  tools: [refundCustomer],
  model: new ScriptedModel([
    [functionCall("refund_customer", { amount: 20 }, { callId: "call_1" })],
    [functionCall("refund_customer", { amount: 5000 }, { callId: "call_2" })],
    [assistantMessage("Done.")]
  ])
});

const result = await run(agent, "Refund $20 and $5,000.");
for (const item of result.newItems) {
  if (item.type === "tool_call_item" && item.rawItem.type === "function_call") {
    console.log(`${item.rawItem.name} ${item.rawItem.arguments}`);
  } else if (item.type === "tool_call_output_item") {
    console.log(`  ${item.output}`);
  }
}

// A message alone cannot prove that the stopped refund never ran.
assert.deepEqual(refunds, [20]);
