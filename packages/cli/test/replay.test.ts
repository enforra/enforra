import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalAuditLogger } from "@enforra/local-audit";
import { evaluatePolicy, parsePolicyYaml } from "@enforra/policy-core";
import { beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";
import { formatReplay } from "../src/replay.js";

const refunds = (limit: number, head = ""): string => `version: 1
${head}
defaults:
  decision: block
policies:
  - id: small-refunds
    match: { tool: stripe.refund }
    conditions:
      - { field: args.amount, operator: lte, value: ${limit} }
    decision: allow
  - id: ask-for-other-refunds
    match: { tool: stripe.refund }
    decision: require_approval
`;

let dir: string;
let auditPath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "enforra-replay-"));
  auditPath = join(dir, "audit.jsonl");
});

/** Writes what the SDK writes: one event before a call, and another one when it has run. */
async function call(
  policySource: string,
  args: Record<string, unknown>,
  { tool = "stripe.refund", context }: { tool?: string; context?: Record<string, unknown> } = {}
): Promise<void> {
  const input = { agent: "support", tool, args, context };
  const result = evaluatePolicy(parsePolicyYaml(policySource), input);
  const logger = createLocalAuditLogger(auditPath);
  const runs = result.decision === "allow" || result.decision === "log_only";
  for (const status of runs ? (["decision_logged", "executed"] as const) : ["blocked" as const])
    await logger.append({
      ...input,
      decision: result.decision,
      matchedPolicyId: result.matchedPolicyId,
      status,
      observed_decision: result.observedDecision
    });
}

async function replayWith(policySource: string, ...more: string[]) {
  const lines: string[] = [];
  const errors: string[] = [];
  await writeFile(join(dir, "new.yaml"), policySource);
  const exitCode = await runCli(["replay", "--policy", "new.yaml", "--audit", auditPath, ...more], {
    cwd: dir,
    stdout: { log: (text: string) => lines.push(text) },
    stderr: { error: (text: string) => errors.push(text) }
  });
  return { exitCode, text: lines.join("\n"), errors: errors.join("\n") };
}

describe("replay", () => {
  it("counts a call with two events once, and says what a new rule changes", async () => {
    for (const amount of [10, 20, 30, 40, 900]) await call(refunds(50), { amount });
    const before = await readFile(auditPath, "utf8");
    expect(before.trim().split("\n")).toHaveLength(9);

    expect(await replayWith(refunds(25))).toEqual({
      exitCode: 0,
      errors: "",
      text: `Calls in the log: 5
Decided the same: 3

Decided differently:
  2  stripe.refund  allow -> require_approval  ask-for-other-refunds`
    });
    expect(await readFile(auditPath, "utf8")).toBe(before);
  });

  it("finds no difference with the same policy", async () => {
    await call(refunds(50), { amount: 10 });
    expect((await replayWith(refunds(50))).text).toBe("Calls in the log: 1\nDecided the same: 1");
  });

  it.each([
    ["the old policy", "mode: observe", ""],
    ["the new policy", "", "mode: observe"],
    ["both", "observe_only: true", "mode: observe"]
  ])("compares what the policy itself says with observe mode in %s", async (_, old, next) => {
    for (const amount of [10, 40, 900]) await call(refunds(50, old), { amount });
    const { text } = await replayWith(refunds(25, next));
    expect(text).toContain("Decided the same: 2\n");
    expect(text).toContain("  1  stripe.refund  allow -> require_approval  ask-for-other-refunds");
  });

  it("names the default when no rule fits any more", async () => {
    await call(refunds(50), { amount: 10 });
    const { text } = await replayWith(refunds(50).replaceAll("stripe.refund", "other.tool"));
    expect(text).toContain("  1  stripe.refund  allow -> block  (no rule fits)");
  });

  it("puts the most frequent difference first", async () => {
    await call(refunds(50), { amount: 900 });
    for (const amount of Array(10).fill(10)) await call(refunds(50), { amount });
    const { text } = await replayWith("version: 1\ndefaults: { decision: block }\npolicies: []");
    expect(text.split("\n").slice(-2)).toEqual([
      "  10  stripe.refund  allow -> block  (no rule fits)",
      "   1  stripe.refund  require_approval -> block  (no rule fits)"
    ]);
  });

  describe("with a hidden value", () => {
    const args = { amount: 10, password: "a", login: { secret: "b" }, token: { user: "kim" } };
    const policy = (conditions: string): string => `version: 1
policies:
  - id: looks
    match: { tool: http.get }
    conditions: ${conditions}
    decision: allow
`;
    const yes = "{ field: args.amount, operator: eq, value: 10 }";
    const no = "{ field: args.amount, operator: eq, value: 11 }";
    const hidden = "{ field: args.password, operator: eq, value: a }";

    it.each([
      ["a hidden value", `[${hidden}]`, true],
      ["an object with one in it", "[{ field: args.login, operator: neq, value: a }]", true],
      ["a field of a hidden object", "[{ field: args.token.user, operator: eq, value: a }]", true],
      ["a field that is not there", "[{ field: args.login.user, operator: eq, value: a }]", false],
      ["all, and the other check fits", `{ all: [${yes}, ${hidden}] }`, true],
      ["all, and the other check does not fit", `{ all: [${no}, ${hidden}] }`, false],
      ["any, and the other check fits", `{ any: [${yes}, ${hidden}] }`, false],
      ["any, and the other check does not fit", `{ any: [${no}, ${hidden}] }`, true],
      ["any without a hidden value", `{ any: [${no}] }`, false]
    ])("%s", async (_, conditions, isOpen) => {
      await call("version: 1\npolicies: []", args, { tool: "http.get" });
      const { text } = await replayWith(policy(conditions));
      expect(text.includes("Not certain, because the log hides a value: 1")).toBe(isOpen);
    });

    it("does not matter in a rule about another tool", async () => {
      await call("version: 1\npolicies: []", args, { tool: "other" });
      const { text } = await replayWith(policy(`[${hidden}]`));
      expect(text).toBe("Calls in the log: 1\nDecided the same: 1");
    });
  });

  it("reads the log of Python, and leaves out lines that are no events", async () => {
    const event = {
      agent: "support",
      tool_name: "stripe.refund",
      decision: "allow",
      observed_decision: null,
      matched_policy_id: "small-refunds",
      args_redacted: { amount: 40 },
      context_redacted: { environment: "production" }
    };
    const lines = [
      { ...event, status: "decision_logged" },
      { ...event, status: "executed" },
      { ...event, status: "decision_logged", args_redacted: null },
      { ...event, status: "decision_logged", tool_name: null },
      { note: "no event" }
    ].map((line) => JSON.stringify(line));
    await appendFile(auditPath, [...lines, '{"agent": "supp', "", "7"].join("\r\n"));

    const policy = refunds(50)
      .replace("args.amount", "context.environment")
      .replace("lte", "neq")
      .replace("50", "production");
    expect((await replayWith(policy)).text).toBe(`Calls in the log: 1
Decided the same: 0

Decided differently:
  1  stripe.refund  allow -> require_approval  ask-for-other-refunds`);
  });

  it("prints no line break that stands in a name", () => {
    const text = formatReplay({
      calls: 1,
      same: 0,
      notCertain: 0,
      different: [{ count: 1, tool: "a\nb", before: "allow", after: "block", policyId: "c\nd" }]
    });
    expect(text.split("\n").at(-1)).toBe("  1  a\\u{a}b  allow -> block  c\\u{a}d");
  });

  it("ends with 1 without a policy, a policy file, a valid policy or a log", async () => {
    expect(await replayWith(refunds(50))).toMatchObject({
      exitCode: 1,
      errors: `Audit log not found: ${auditPath}`
    });
    await call(refunds(50), { amount: 10 });
    expect(await replayWith("version: 2")).toMatchObject({ exitCode: 1, text: "" });

    const errors: string[] = [];
    const io = { cwd: dir, stderr: { error: (text: string) => errors.push(text) } };
    expect(await runCli(["replay", "--audit", auditPath], io)).toBe(1);
    expect(await runCli(["replay", "--policy", "no.yaml", "--audit", auditPath], io)).toBe(1);
    expect(errors).toEqual([
      "replay needs a policy to decide with: --policy <file>",
      `Policy not found: ${join(dir, "no.yaml")}`
    ]);
  });
});
