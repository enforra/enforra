import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluatePolicy,
  loadPolicyFile,
  type PolicyCondition,
  type PolicyRule
} from "@enforra/policy-core";
import { describe, expect, it } from "vitest";
import { lintPolicy } from "../src/lint.js";

function rule(id: string, changes: Partial<PolicyRule> = {}): PolicyRule {
  return { id, match: { tool: "stripe.refund" }, decision: "block", ...changes };
}

function amount(operator: PolicyCondition["operator"], value: number): PolicyCondition {
  return { field: "args.amount", operator, value };
}

function lint(...policies: PolicyRule[]) {
  return lintPolicy({ version: 1, policies });
}

const warning = [{ kind: "shadowed", id: "later", by: "first" }];

describe("lintPolicy", () => {
  it("reports duplicate IDs once, even for unrelated tools", () => {
    expect(
      lint(
        rule("same"),
        rule("same", { match: { tool: "a" } }),
        rule("same", { match: { tool: "b" } })
      )
    ).toEqual([{ kind: "duplicate", id: "same" }]);
  });

  it("respects priority, ties and file order without changing the input", () => {
    const last = rule("later", { conditions: [amount("gt", 500)] });
    const first = rule("first", { priority: 20 });
    const policies = [last, first];
    expect(lintPolicy({ version: 1, policies })).toEqual(warning);
    expect(policies).toEqual([last, first]);
    expect(lint(first, { ...last, priority: 20 })).toEqual(warning);
    expect(lint({ ...last, priority: 10 }, first)).toEqual([]);
  });

  it("allows wildcards on the earlier rule but never widens a specific match", () => {
    const specific = rule("later", { match: { agent: "agent", tool: "stripe.refund" } });
    const broad = rule("first", { match: { tool: "*", agent: "*" } });
    expect(lint(broad, specific)).toEqual(warning);
    expect(lint(specific, broad)).toEqual([]);
    expect(lint(specific, rule("first"))).toEqual([]);
    expect(lint(rule("first"), specific)).toEqual(warning);
    expect(lint(rule("first"), rule("later", { match: { agent: "agent" } }))).toEqual([]);
  });

  it("compares flat lists and all groups by condition rather than position", () => {
    const env: PolicyCondition = { field: "context.env", operator: "eq", value: "prod" };
    const first = rule("first", { conditions: [env] });
    const later = rule("later", { conditions: { all: [amount("gt", 20), env] } });
    expect(lint(first, later)).toEqual(warning);
    expect(lint(later, first)).toEqual([]);
    expect(lint(first, { ...later, conditions: [{ ...env, field: "args.env" }] })).toEqual([]);
  });

  it.each([
    ["gt", 50, "gt", 500, true],
    ["gt", 50, "gte", 50, false],
    ["gte", 50, "gt", 50, true],
    ["gte", 50, "gte", 49, false],
    ["lt", 50, "lte", 49, true],
    ["lt", 50, "lte", 50, false],
    ["lte", 50, "lt", 50, true],
    ["lte", 50, "lte", 51, false],
    ["gt", 0, "lt", 10, false],
    ["lt", 5, "gt", 1, false]
  ] as const)("compares %s %i against %s %i", (a, x, b, y, covered) => {
    expect(
      lint(
        rule("first", { decision: "require_approval", conditions: [amount(a, x)] }),
        rule("later", { conditions: [amount(b, y)] })
      )
    ).toEqual(covered ? warning : []);
  });

  it.each([
    { operator: "eq", value: true },
    { operator: "eq", value: 0 },
    { operator: "neq", value: "prod" }
  ] as const)("accounts for different decisions with $operator $value", (condition) => {
    const conditions = [{ field: "args.flag", ...condition }];
    const first = rule("first", { conditions, decision: "allow" });
    const later = rule("later", { conditions });
    expect(lint(first, later)).toEqual([]);
    expect(
      lint({ ...first, decision: "log_only" }, { ...later, decision: "require_approval" })
    ).toEqual([]);
    expect(lint({ ...first, decision: "block" }, { ...later, decision: "allow" })).toEqual(warning);
  });

  it("checks numeric warnings against the evaluator at and around both bounds", () => {
    const bounds = (["gt", "gte", "lt", "lte"] as const).flatMap((op) =>
      [0, 1].map((n) => amount(op, n))
    );
    for (const a of bounds) {
      for (const b of bounds) {
        const policies = [rule("first", { conditions: [a] }), rule("later", { conditions: [b] })];
        const reachable = [-1, 0, 0.5, 1, 2].some(
          (value) =>
            evaluatePolicy(
              { version: 1, policies },
              {
                agent: "demo",
                tool: "stripe.refund",
                args: { amount: value }
              }
            ).matchedPolicyId === "later"
        );
        expect(lint(...policies), JSON.stringify([a, b])).toEqual(reachable ? [] : warning);
      }
    }
  });

  it("does not combine rules or infer coverage from any groups", () => {
    const low = rule("low", { conditions: [amount("lte", 50)] });
    const high = rule("high", { conditions: [amount("gt", 50)] });
    expect(lint(low, high, rule("fallback"))).toEqual([]);
    const either = rule("either", { conditions: { any: [amount("gt", 50), amount("lt", 0)] } });
    expect(lint(either, high)).toEqual([]);
    expect(lint(high, either)).toEqual([]);
  });
});

const root = fileURLToPath(new URL("../../../", import.meta.url));
function policyFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "dist", ".enforra", ".venv"].includes(entry.name)
        ? []
        : policyFiles(path);
    }
    return /\.ya?ml$/.test(entry.name) && !/[.-]cases\.ya?ml$/.test(entry.name) ? [path] : [];
  });
}

it("finds no warnings in the repository policies", async () => {
  const paths = ["policies", "policy-packs", "examples", "templates"].flatMap((dir) =>
    policyFiles(join(root, dir))
  );
  expect(paths.length).toBeGreaterThanOrEqual(33);
  for (const path of paths) {
    expect(lintPolicy(await loadPolicyFile(path)), relative(root, path)).toEqual([]);
  }
});
