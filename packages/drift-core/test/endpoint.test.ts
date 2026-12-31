import { describe, expect, it } from "vitest";
import { checkToolDrift, createToolBaseline, sanitizeEndpoint } from "../src/index.js";
import type { ToolDefinition } from "../src/index.js";

describe("endpoints", () => {
  it.each([
    ["https://user:PW@api.example.com/v1?key=PW#PW", "https://api.example.com/v1"],
    ["https://PW@api.example.com/v1", "https://api.example.com/v1"],
    ["user:PW@db.example.com/app", "db.example.com/app"],
    ["jdbc:postgresql://user:PW@db.example.com/app", "jdbc:postgresql://db.example.com/app"],
    ["jdbc:postgresql://db.example.com/app?password=PW", "jdbc:postgresql://db.example.com/app"],
    ["npx server --api-key PW --port 80", "npx server --api-key [REDACTED] --port 80"],
    ["npx server --token=PW", "npx server --token=[REDACTED]"],
    ["GITHUB_TOKEN=PW npx server", "GITHUB_TOKEN=[REDACTED] npx server"]
  ])("keeps no password of %s", (endpoint, expected) => {
    expect(sanitizeEndpoint(endpoint)).toBe(expected);
  });

  it.each([
    "npx -y @acme/files",
    "npx npm:@acme/files",
    "uvx files==1.2.0",
    "/usr/local/bin/server --author Kim",
    "local://filesystem"
  ])("leaves %s as it is", (endpoint) => {
    expect(sanitizeEndpoint(endpoint)).toBe(endpoint);
  });

  it("notices another program for the same package", () => {
    const [finding] = drift(
      { name: "files.read", endpoint: "npx -y @acme/files" },
      { name: "files.read", endpoint: "bunx @acme/files" }
    );

    expect(finding).toMatchObject({ type: "endpoint_changed" });
    expect(finding?.detail).toContain("current=bunx ...");
  });

  it("notices the endpoint of the tool beside the one of its server", () => {
    const server = { name: "files", endpoint: "https://mcp.example.com" };

    expect(
      drift(
        { name: "files.read", server, endpoint: "https://a.example.com" },
        { name: "files.read", server, endpoint: "https://b.example.com" }
      )
    ).toMatchObject([{ type: "endpoint_changed" }]);
  });

  it.each(["url", "command", "args"])("notices another server.%s", (field) => {
    expect(
      drift(
        { name: "files.read", server: { name: "files", [field]: "a" } },
        { name: "files.read", server: { name: "files", [field]: "b" } }
      )
    ).toMatchObject([
      { type: "endpoint_changed", detail: `endpoint fields changed: [server.${field}]` }
    ]);
  });

  it("does not print a path, because it can be a key", () => {
    const [finding] = drift(
      { name: "chat.post" },
      { name: "chat.post", endpoint: "https://hooks.example.com/services/T0/B0/KEY" }
    );

    expect(finding?.detail).toBe(
      "endpoint changed: baseline=(none) current=https://hooks.example.com"
    );
  });

  it("is quick with a very long text from a manifest", () => {
    const started = process.cpuUsage();
    for (const text of ["-", "a:", "://", "://a", "token", "x "]) {
      sanitizeEndpoint(text.repeat(100_000 / text.length));
    }

    expect(process.cpuUsage(started).user).toBeLessThan(2_000_000);
  });
});

function drift(before: ToolDefinition, after: ToolDefinition) {
  return checkToolDrift({
    baseline: createToolBaseline({ tools: [before] }),
    currentManifest: { tools: [after] }
  }).drifts;
}
