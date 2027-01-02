import type { SavedRun } from "../src/n8n.js";
import type { Tool } from "../src/tools.js";

const tool = (name: string, isReading: boolean): Tool => ({
  node: name,
  name,
  description: `${name} it`,
  parameters: { type: "object", properties: {} },
  isReading
});

/** A customer wants money back: the agent has looked up the order and paid. */
export const savedRun = (changes: Partial<SavedRun> = {}): SavedRun => ({
  id: "7",
  startedAt: "2027-01-01T10:00:00.000Z",
  workflow: "Shop",
  agent: "Support",
  model: "gpt-4o",
  usesResponses: false,
  settings: {},
  system: "You help customers.",
  talk: [{ role: "user", content: "Refund A-1 please" }],
  tools: [tool("find_order", true), tool("refund_order", false), tool("ask_a_person", false)],
  steps: [
    { tool: "find_order", args: { order: "A-1" }, answer: '[{"total":42}]' },
    { tool: "refund_order", args: { order: "A-1", amount: 42 }, answer: '[{"refunded":42}]' }
  ],
  answer: "Done.",
  ...changes
});
