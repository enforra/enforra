import { describe, expect, it } from "vitest";
import { analyzePolicyImpact } from "../src/index.js";
import type { PolicyDocumentRef } from "../src/index.js";

describe("policy-impact", () => {
  describe("analyzePolicyImpact", () => {
    it("detects policy rule match for allow decisions on drifted tools", () => {
      const drifts = [
        {
          tool: "fs.read",
          type: "permissions_expanded" as const,
          severity: "high" as const,
          detail: "expanded"
        }
      ];
      const policyDocument: PolicyDocumentRef = {
        version: 1,
        policies: [
          {
            id: "allow-fs",
            match: { tool: "fs.read" },
            decision: "allow"
          }
        ]
      };

      const affected = analyzePolicyImpact({ drifts, policyDocument });
      expect(affected.length).toBe(1);
      expect(affected[0]?.policyId).toBe("allow-fs");
      expect(affected[0]?.tool).toBe("fs.read");
      expect(affected[0]?.severity).toBe("high");
    });

    it("matches policy rule with unconstrained match (omitted match.tool)", () => {
      const drifts = [
        {
          tool: "fs.read",
          type: "permissions_expanded" as const,
          severity: "high" as const,
          detail: "expanded"
        }
      ];
      const policyDocument: PolicyDocumentRef = {
        version: 1,
        policies: [
          {
            id: "agent-wide-allow",
            match: { agent: "some-agent" }, // match.tool is undefined
            decision: "allow"
          }
        ]
      };

      const affected = analyzePolicyImpact({ drifts, policyDocument });
      expect(affected.length).toBe(1);
      expect(affected[0]?.policyId).toBe("agent-wide-allow");
      expect(affected[0]?.tool).toBe("fs.read");
    });

    it("avoids duplicate affected policy entries when wildcard allow covers new high-risk tool", () => {
      const drifts = [
        {
          tool: "terminal.run",
          type: "new_tool" as const,
          severity: "high" as const,
          detail: "new high-risk tool"
        }
      ];
      const policyDocument: PolicyDocumentRef = {
        version: 1,
        policies: [
          {
            id: "wildcard-allow",
            match: { tool: "*" },
            decision: "allow"
          }
        ]
      };

      const affected = analyzePolicyImpact({ drifts, policyDocument });
      // Should not have duplicate wildcard-allow records
      expect(affected.length).toBe(1);
      expect(affected[0]?.policyId).toBe("wildcard-allow");
    });

    const block = { id: "block", match: { tool: "t" }, decision: "block" };
    const allowAll = { id: "allow-all", match: { tool: "*" }, decision: "allow" };
    const conditions = [{ field: "args.path", operator: "eq", value: "/tmp" }];

    it.each<[string, PolicyDocumentRef, string[]]>([
      ["a rule that blocks first", { version: 1, policies: [block, allowAll] }, []],
      [
        "a rule that allows first because of its priority",
        { version: 1, policies: [block, { ...allowAll, priority: 1 }] },
        ["allow-all"]
      ],
      [
        "a rule that blocks only under a condition",
        { version: 1, policies: [{ ...block, conditions }, allowAll] },
        ["allow-all"]
      ],
      [
        "a rule that blocks only one agent",
        { version: 1, policies: [{ ...block, match: { agent: "a", tool: "t" } }, allowAll] },
        ["allow-all"]
      ],
      [
        "a rule that only logs",
        { version: 1, policies: [{ ...block, id: "log", decision: "log_only" }] },
        ["log"]
      ],
      [
        "the default decision",
        { version: 1, defaults: { decision: "allow" }, policies: [] },
        ["default"]
      ],
      [
        "a default decision that no call reaches",
        { version: 1, defaults: { decision: "allow" }, policies: [block] },
        []
      ],
      [
        "a rule for all tools that blocks",
        { version: 1, policies: [{ ...allowAll, decision: "block" }] },
        []
      ],
      ["no rule at all", { version: 1, policies: [] }, ["none"]]
    ])("looks at the rules in their order: %s", (_name, policyDocument, expected) => {
      const drifts = [
        { tool: "t", type: "new_tool" as const, severity: "high" as const, detail: "new" }
      ];

      expect(analyzePolicyImpact({ drifts, policyDocument }).map((a) => a.policyId)).toEqual(
        expected
      );
    });
  });
});
