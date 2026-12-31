import { describe, expect, it } from "vitest";
import { checkToolDrift } from "../src/index.js";
import type { BaselineTool, ToolDefinition } from "../src/index.js";

const files: ToolDefinition = {
  name: "files.read",
  input_schema: { type: "object", properties: { token: {} }, required: ["path"] },
  endpoint: "npx -y @acme/files /data"
};
const program: ToolDefinition = {
  name: "files.write",
  parameters: { type: "object", required: ["path"] },
  endpoint: "C:\\Tools\\files.exe",
  annotations: { readOnlyHint: false }
};
const chat: ToolDefinition = {
  name: "chat.post",
  inputSchema: { type: "object" },
  endpoint: "https://user:password@api.example.com/mcp?key=1"
};

/** The hashes are from version 0.1.0, which wrote them for the tools above. */
const olderEntries = [
  olderEntry("files.read", "be7d3428b81d1e91fd8c6d30f0f77995cc19b0edd9211fbfd1ae1cf0b1c5749c"),
  olderEntry("files.write", "f7fcde5769776bfd9b0d6189b3c11dbbc7e65eaf01e977dabec1b3ec91c8593a"),
  {
    ...olderEntry("chat.post", "6195373e57e591ed094a3906b8ae1564678e4176e4df7bd112771e30364fc9eb"),
    schemaFingerprint: "a2c799262a3ce3c19ef5cdd983bf3d12b43ab3c426227091b909dcb7054738c0"
  }
];

describe("a baseline of version 0.1.0", () => {
  it("gives no false alarm, and says in which fields a change cannot be seen", () => {
    const { drifts, notices } = check([files, program, chat]);

    expect(drifts).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("in: annotations, endpoint, input_schema, parameters.");
  });

  it("still shows what that version stored", () => {
    expect(
      check([
        { ...files, endpoint: "npx -y @other/files /data" },
        { ...program, endpoint: "D:\\files.exe" },
        { ...chat, inputSchema: { type: "object", required: ["to"] } }
      ]).drifts.map(({ tool, type }) => `${tool}: ${type}`)
    ).toEqual([
      "files.read: endpoint_changed",
      "files.write: endpoint_changed",
      "chat.post: schema_changed",
      "chat.post: required_args_added"
    ]);
  });

  it("is named even when no field is known to be missing", () => {
    expect(check([chat]).notices).toEqual([
      "The baseline is from an older version of Enforra, which did not store everything. Record it again to have everything compared."
    ]);
  });
});

function check(tools: ToolDefinition[]) {
  const names = tools.map(({ name }) => name);
  return checkToolDrift({
    baseline: {
      version: 1,
      createdAt: "2026-06-01T00:00:00.000Z",
      toolCount: tools.length,
      tools: olderEntries.filter(({ name }) => names.includes(name))
    },
    currentManifest: { tools }
  });
}

function olderEntry(name: string, endpointFingerprint: string): BaselineTool {
  return {
    name,
    fingerprint: "not compared",
    schemaFingerprint: "",
    descriptionFingerprint: "",
    capabilities: [],
    permissions: [],
    riskTags: [],
    requiredArgs: [],
    sensitiveArgs: [],
    metadataFingerprint: "",
    server: { endpointFingerprint }
  };
}
