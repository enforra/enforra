import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createEnforraClient } from "@enforra/sdk-node";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { tool } from "@langchain/core/tools";
import { MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import { z } from "zod";

const enforra = await createEnforraClient({
  policyPath: fileURLToPath(new URL("../policy.yaml", import.meta.url)),
  auditPath: fileURLToPath(new URL("../.enforra/audit.jsonl", import.meta.url)),
  agent: "support-agent"
});

const refunds: number[] = [];
const refundCustomer = tool(
  async ({ amount }) => {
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
  },
  {
    name: "refund_customer",
    description: "Refund an amount in dollars to the customer.",
    schema: z.object({ amount: z.number() })
  }
);

const model = fakeModel()
  .respondWithTools([{ name: "refund_customer", args: { amount: 20 } }])
  .respondWithTools([{ name: "refund_customer", args: { amount: 5000 } }])
  .respond(new AIMessage("Done."));

const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", async (state) => ({
    messages: [await model.invoke(state.messages)]
  }))
  .addNode("tools", new ToolNode([refundCustomer]))
  .addEdge(START, "agent")
  .addConditionalEdges("agent", toolsCondition)
  .addEdge("tools", "agent")
  .compile();

const result = await graph.invoke({ messages: [new HumanMessage("Refund $20 and $5,000.")] });
for (const message of result.messages) {
  if (AIMessage.isInstance(message)) {
    for (const call of message.tool_calls ?? []) {
      console.log(`${call.name} ${JSON.stringify(call.args)}`);
    }
  } else if (ToolMessage.isInstance(message)) {
    console.log(`  ${message.text}`);
  }
}

// Only the smaller refund should reach the payment callback.
assert.deepEqual(refunds, [20]);
