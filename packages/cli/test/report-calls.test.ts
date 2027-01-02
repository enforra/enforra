import { describe, expect, it } from "vitest";
import { countBy, oneEventPerCall, summarizeCalls, type CallEvent } from "../src/report-calls.js";

const before: CallEvent = {
  agent: "support",
  tool: "stripe.refund",
  decision: "allow",
  matchedPolicyId: "small-refunds",
  status: "decision_logged"
};
const after = (status: string, more: CallEvent = {}): CallEvent => ({ ...before, status, ...more });

describe("oneEventPerCall", () => {
  it.each(["executed", "logged", "failed"])(
    "keeps the event from before a call that %s",
    (status) => {
      expect(oneEventPerCall([before, after(status)])).toEqual([before]);
    }
  );

  it("keeps the event from afterwards when the one from before is missing", () => {
    expect(oneEventPerCall([after("executed")])).toEqual([after("executed")]);
  });

  it("counts calls that run at the same time one by one", () => {
    const events = [before, before, after("executed"), before, after("failed"), after("executed")];
    expect(oneEventPerCall(events)).toHaveLength(3);
  });

  it.each<CallEvent>([
    { agent: "sales" },
    { tool: "stripe.charge" },
    { decision: "log_only" },
    { matchedPolicyId: "other" }
  ])("does not take an event for the end of another call: %j", (other) => {
    expect(oneEventPerCall([before, after("executed", other)])).toHaveLength(2);
  });

  it("keeps calls that never ran", () => {
    const stopped = [after("blocked", { decision: "block" }), after("pending_approval")];
    expect(oneEventPerCall(stopped)).toEqual(stopped);
  });
});

describe("summarizeCalls", () => {
  it("counts every decision once, and how the calls ended", () => {
    const summary = summarizeCalls([
      before,
      after("executed"),
      before,
      after("failed"),
      after("blocked", { decision: "block", agent: "sales", matchedPolicyId: undefined }),
      after("pending_approval", { decision: "require_approval" }),
      after("decision_logged", { decision: "log_only", tool: "crm.read" }),
      after("logged", { decision: "log_only", tool: "crm.read" })
    ]);

    expect(summary).toEqual({
      total: 5,
      allow: 2,
      block: 1,
      require_approval: 1,
      log_only: 1,
      failed: 1,
      wouldHaveBlocked: 0,
      wouldHaveRequiredApproval: 0,
      agents: { support: 4, sales: 1 },
      tools: { "stripe.refund": 4, "crm.read": 1 },
      rules: { "small-refunds": 4 },
      withoutRule: 1
    });
  });

  it("says what observe mode let run", () => {
    const observed = (observedDecision: "block" | "require_approval"): CallEvent[] => [
      { ...before, observedDecision },
      { ...after("executed"), observedDecision }
    ];

    expect(
      summarizeCalls([...observed("block"), ...observed("block"), ...observed("require_approval")])
    ).toMatchObject({ total: 3, allow: 3, wouldHaveBlocked: 2, wouldHaveRequiredApproval: 1 });
  });

  it("is all zeros for an empty log", () => {
    expect(summarizeCalls([])).toMatchObject({
      total: 0,
      failed: 0,
      agents: {},
      tools: {},
      rules: {},
      withoutRule: 0
    });
  });
});

describe("countBy", () => {
  it("puts the most frequent name first, and names with the same number in the order of the alphabet", () => {
    const names = ["b", "a", "c", "c", undefined];
    expect(Object.entries(countBy(names, (name) => name))).toEqual([
      ["c", 2],
      ["a", 1],
      ["b", 1]
    ]);
  });
});
