// An AI agent wants to refund $20, and then $5,000. policy.yaml says what it may do on its own.
// A short script plays the agent, and no money moves: no model, no API key, no account.
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createEnforraClient } from "@enforra/sdk-node";

const enforra = await createEnforraClient({
  policyPath: fileURLToPath(new URL("policy.yaml", import.meta.url)),
  auditPath: fileURLToPath(new URL(".enforra/audit.jsonl", import.meta.url))
});

for (const amount of [20, 5000]) {
  await say(style(1, `\nAI agent wants to refund ${dollars(amount)}`));

  // Enforra reads the policy first. `execute` only runs when the policy allows the call.
  const result = await enforra.enforceToolCall({
    agent: "support-agent",
    tool: "stripe.refund",
    args: { amount },
    execute: async () => refund(amount)
  });

  if (result.ok) {
    await say(style(32, "  Enforra allows it"));
    await say(`  ${result.data}`);
  } else if (result.decision === "require_approval") {
    // The refund has not run. This application asks a person, and runs it after a yes.
    await say(style(33, "  Enforra stops it and asks you"));
    const approved = await ask("  Approve? [y/N] ");
    await say(approved ? `  ${refund(amount)}` : "  Nothing was refunded");
  } else {
    await say(style(31, `  Enforra stops it: ${result.error?.message ?? result.reason}`));
  }
}

/** In your application, this calls the payment provider. */
function refund(amount) {
  return `${dollars(amount)} refunded`;
}

/** Only a clear yes counts. No answer, such as at the end of the input, is a no. */
async function ask(question) {
  process.stdout.write(question);
  const keyboard = createInterface({ input: process.stdin });
  for await (const answer of keyboard) {
    keyboard.close();
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  }
  return false;
}

/** With a short pause in a terminal, so that you can read along. */
async function say(line) {
  console.log(line);
  await pause(process.stdout.isTTY ? 700 : 0);
}

function dollars(amount) {
  return `$${amount.toLocaleString("en-US")}`;
}

/** Bold or in color, where the terminal can do that. */
function style(code, text) {
  return process.stdout.hasColors?.() ? `\x1b[${code}m${text}\x1b[0m` : text;
}
