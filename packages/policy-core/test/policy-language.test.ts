import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluatePolicy, parsePolicyYaml, type Decision } from "../src/index.js";

type Case = {
  name: string;
  policy: string;
  call: {
    agent: string;
    tool: string;
    args: Record<string, unknown>;
    context?: Record<string, unknown>;
  };
  expect: "refused" | { decision: Decision; matchedPolicyId: string | null };
};

const cases = JSON.parse(
  readFileSync(new URL("../../test-vectors/policy-language.json", import.meta.url), "utf8")
) as Case[];

describe("policy language, the same as in the Python package", () => {
  it.each(cases)("$name", ({ policy, call, expect: expected }) => {
    if (expected === "refused") {
      expect(() => parsePolicyYaml(policy)).toThrow();
      return;
    }

    const { decision, matchedPolicyId } = evaluatePolicy(parsePolicyYaml(policy), call);
    expect({ decision, matchedPolicyId: matchedPolicyId ?? null }).toEqual(expected);
  });
});

describe("errors of a policy that cannot work", () => {
  const load = (rule: string) => () =>
    parsePolicyYaml(`version: 1\npolicies:\n  - id: rule\n${rule}\n    decision: block\n`);

  it("says that a pattern is not supported, for a tool as well as for an agent", () => {
    expect(load('    match: {tool: "web.*"}')).toThrow(/patterns are not supported/);
    expect(load('    match: {agent: "support-*"}')).toThrow(/patterns are not supported/);
  });

  it("says where a field has to start", () => {
    expect(
      load("    match: {tool: t}\n    conditions:\n      - {field: amount, operator: gt, value: 5}")
    ).toThrow(/field must start with .*args\..*context\./);
  });

  it.each([
    ["{field: args.b, operator: equals, value: 1}", "operator", /expected one of "eq"\|"neq"/],
    ["{field: args.b, operator: eq, value: [1, 2]}", "value", /a text, a number, true or false/],
    ["{field: args.b, operator: eq}", "value", /a text, a number, true or false/],
    ["{field: args.b, operator: gt, value: 1, valeu: 2}", undefined, /"valeu"/]
  ])("names the condition with the mistake in %s", (condition, field, message) => {
    const fine = "{field: args.a, operator: eq, value: 1}";
    const list = `[${fine}, ${condition}]`;

    for (const [conditions, path] of [
      [list, [1]],
      [`{any: ${list}}`, ["any", 1]]
    ] as const) {
      expect(load(`    match: {tool: t}\n    conditions: ${conditions}`)).toThrow(
        expect.objectContaining({
          issues: [
            expect.objectContaining({
              path: ["policies", 0, "conditions", ...path, ...(field === undefined ? [] : [field])],
              message: expect.stringMatching(message)
            })
          ]
        })
      );
    }
  });

  it.each(["", "[]", "{}", "text"])("refuses conditions that are empty or no list: %s", (empty) => {
    expect(load(`    match: {tool: t}\n    conditions: ${empty}`)).toThrow();
  });

  it("says that a number must not stand in quotes", () => {
    expect(
      load(
        '    match: {tool: t}\n    conditions:\n      - {field: args.amount, operator: gte, value: "5"}'
      )
    ).toThrow(/operator gte needs a number without quotes/);
  });
});
