import { describe, expect, it } from "vitest";
import {
  checkToolDrift,
  createToolBaseline,
  parseBaselineFile,
  parseToolManifest
} from "../src/index.js";
import type { DriftCheckResult, RiskProfile, ToolDefinition } from "../src/index.js";

describe("fields that Enforra does not know", () => {
  it.each([
    ["changed", { annotations: { readOnlyHint: true } }, { annotations: { readOnlyHint: false } }],
    ["added", {}, { annotations: { destructiveHint: true } }],
    ["removed", { annotations: { readOnlyHint: true } }, {}]
  ])("are reported when they are %s", (_name, before, after) => {
    expect(check({ name: "t", ...before }, { name: "t", ...after }).drifts).toEqual([
      {
        tool: "t",
        type: "other_fields_changed",
        severity: undefined,
        detail: "other fields changed since baseline: [annotations]"
      }
    ]);
  });

  it("name each field, also inside of server", () => {
    const [finding] = check(
      { name: "t", title: "Read", outputSchema: {}, server: { name: "s", transport: "stdio" } },
      { name: "t", title: "Write", outputSchema: {}, server: { name: "s", transport: "http" } }
    ).drifts;

    expect(finding?.detail).toContain("[server.transport, title]");
  });

  it("have a severity of their own, medium unless the risk profile says something else", () => {
    const severityWith = (riskProfile: RiskProfile) =>
      check({ name: "t", title: "Read" }, { name: "t", title: "Write" }, riskProfile).drifts[0]
        ?.severity;

    expect(severityWith({})).toBe("medium");
    expect(severityWith({ driftSeverities: { other_fields_changed: "low" } })).toBe("low");
  });

  it("keep their passwords out of the baseline, and a new password is no drift", () => {
    const tool = (password: string): ToolDefinition => ({
      name: "t",
      server: {
        name: "s",
        env: { API_KEY: password, REGION: "eu" },
        headers: { Authorization: `Bearer ${password}` },
        args: ["--api-key", password, "--root", "/data"]
      }
    });
    const [entry] = createToolBaseline({ tools: [tool("old")] }).tools;

    expect(entry?.otherFields).toEqual(
      createToolBaseline({ tools: [tool("new")] }).tools[0]?.otherFields
    );
    expect(check(tool("old"), tool("new")).drifts).toEqual([]);
  });

  it("are named when the baseline is too old to compare them", () => {
    const baseline = createToolBaseline({ tools: [{ name: "t" }, { name: "u" }] });
    for (const tool of baseline.tools) {
      delete tool.otherFields;
    }
    const tools = [
      { name: "t", title: "Read", annotations: {} },
      { name: "u", title: "Write" }
    ];

    const result = checkToolDrift({ baseline, currentManifest: { tools } });

    expect(result.drifts).toEqual([]);
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toContain("annotations, title");
  });

  it("do not change the fingerprint of a tool that has none", () => {
    const [entry] = createToolBaseline({
      tools: [{ name: "fs.read", description: "Read", inputSchema: { type: "object" } }]
    }).tools;

    // Written by version 0.1.0.
    expect(entry?.fingerprint).toBe(
      "8abcd1ac432470b0ca5d463235ca509b12d40f4797d6649587d975c85b738bbd"
    );
  });
});

describe("the input schema", () => {
  it.each(["inputSchema", "input_schema", "parameters"])("can be called %s", (name) => {
    const tool = (required: string[]): ToolDefinition => ({
      name: "t",
      [name]: { type: "object", required }
    });

    expect(check(tool([]), tool(["path"])).drifts.map(({ type }) => type)).toEqual([
      "schema_changed",
      "required_args_added"
    ]);
  });
});

describe("an empty field", () => {
  it("is the same as a missing one", () => {
    const empty = parseToolManifest(
      JSON.stringify({
        tools: [
          {
            name: "t",
            description: null,
            inputSchema: null,
            permissions: null,
            capabilities: null,
            riskTags: null,
            endpoint: null,
            server: null,
            metadata: null,
            annotations: null
          }
        ]
      })
    );

    const baseline = parseBaselineFile(
      JSON.stringify(createToolBaseline({ tools: [{ name: "t" }] }))
    );
    expect(checkToolDrift({ baseline, currentManifest: empty }).drifts).toEqual([]);
  });
});

describe("names from a high-risk list", () => {
  const riskProfile: RiskProfile = {
    highRiskPermissions: ["admin"],
    highRiskCapabilities: ["shell"],
    highRiskRiskTags: ["production"],
    driftSeverities: { permissions_expanded: "low", capabilities_expanded: "low" }
  };

  it.each([
    ["permissions", "admin", "read"],
    ["capabilities", "shell", "search"],
    ["riskTags", "production", "beta"]
  ])("make a tool high when it gets one of them in %s later", (field, risky, harmless) => {
    const severityOf = (added: string) =>
      check({ name: "t" }, { name: "t", [field]: [added] }, riskProfile).drifts[0]?.severity;

    expect(severityOf(risky)).toBe("high");
    expect(severityOf(harmless)).not.toBe("high");
  });
});

function check(
  before: ToolDefinition,
  after: ToolDefinition,
  riskProfile?: RiskProfile
): DriftCheckResult {
  return checkToolDrift({
    baseline: createToolBaseline({ tools: [before] }),
    currentManifest: { tools: [after] },
    riskProfile
  });
}
