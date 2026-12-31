import { createEnforraClient } from "@enforra/sdk-node";

// 1. Initialize Enforra client loaded with our local policy
const client = await createEnforraClient({
  policyPath: "./policy.yaml"
});

// 2. Define a tool function wrapped with Enforra policy enforcement
async function refundTool(args: { amount: number }) {
  return client.enforceToolCall({
    agent: "support-agent",
    tool: "support.refund",
    args,
    execute: async () => {
      console.log(`[Stripe API] Processing refund of $${args.amount}...`);
      return { success: true, refundedAmount: args.amount };
    }
  });
}

// 3. Simulate tool calls. A blocked call is an answer, and not an error.
async function showRefund(amount: number): Promise<void> {
  const result = await refundTool({ amount });
  console.log("Decision:", result.decision);
  console.log("Executed:", result.executed ? "yes" : "no");
  if (result.ok) {
    console.log("Result data:", result.data);
  } else {
    console.log("Reason:", result.reason);
  }
}

console.log("--- Scenario 1: Small Refund ($25, Allowed) ---");
await showRefund(25);

console.log("\n--- Scenario 2: Medium Refund ($150, Requires Approval) ---");
await showRefund(150);

console.log("\n--- Scenario 3: Large Refund ($800, Blocked) ---");
await showRefund(800);
