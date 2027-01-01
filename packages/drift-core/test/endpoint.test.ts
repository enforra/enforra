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
    ['npx server --token "PW PW" --port 80', "npx server --token [REDACTED] --port 80"],
    ["GITHUB_TOKEN=PW npx server", "GITHUB_TOKEN=[REDACTED] npx server"],
    ["api.example.com/mcp?code=PW", "api.example.com/mcp"],
    ["localhost:3000/mcp?key=PW", "localhost:3000/mcp"],
    ["npx mcp-remote user:PW@10.0.0.5:3000", "npx mcp-remote 10.0.0.5:3000"],
    [
      "npx mcp-remote https://a.example.com --header 'Authorization: Bearer PW' --debug",
      "npx mcp-remote https://a.example.com --header 'Authorization: [REDACTED]' --debug"
    ],
    ["npx mcp-remote a --header X-Api-Key:PW b", "npx mcp-remote a --header X-Api-Key:[REDACTED] b"]
  ])("keeps no password of %s", (endpoint, expected) => {
    expect(sanitizeEndpoint(endpoint)).toBe(expected);
  });

  it.each([
    "npx -y @acme/files",
    "npx npm:@acme/files",
    "deno run -A npm:files@1.0.0",
    "deno run jsr:@acme/files@latest",
    "docker run -i files:1.2@sha256:0a1b2c",
    "github:acme/files#main",
    "uvx files==1.2.0",
    "npx --no-access-token files",
    "files --token-file /run/secrets/token",
    "files --max-tokens-per-call 100",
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

  it.each([
    ["npm:good-server@1.0.0", "npm:evil-server@1.0.0"],
    ["github:acme/files#main", "github:acme/files#other"]
  ])("notices that %s is now %s", (before, after) => {
    const asCommand = (name: string) => ({
      name: "files.read",
      endpoint: `npx --no-access-token ${name}`
    });
    const asList = (name: string) => ({
      name: "files.read",
      server: { command: "npx", args: ["--no-access-token", name] }
    });

    for (const tool of [asCommand, asList]) {
      expect(drift(tool(before), tool(after))).toMatchObject([{ type: "endpoint_changed" }]);
    }
  });

  it.each([
    ["api.example.com/mcp?key=1", "api.example.com/mcp?key=2"],
    ["https://api.example.com/mcp?key=1", "https://api.example.com/mcp?key=2"]
  ])("does not take a new key in %s for another endpoint", (before, after) => {
    const tool = (address: string) => ({
      name: "chat.post",
      endpoint: address,
      server: { url: address }
    });

    expect(drift(tool(before), tool(after))).toEqual([]);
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

  it.each([
    ["https://hooks.example.com/services/T0/B0/PW", "https://hooks.example.com"],
    ["hooks.example.com/services/T0/B0/PW", "hooks.example.com"],
    ["PW@git.example.com/acme/files", "git.example.com"],
    ["files:3000/PW", "files:3000"],
    ["GITHUB_PAT=PW npx server", "npx ..."],
    ["GITHUB_PAT='PW PW' npx server --verbose", "npx ..."],
    ['GITHUB_PAT="PW PW npx server', "GITHUB_PAT ..."],
    ["npx server PW", "npx ..."],
    ["./server", "./server"],
    ["/usr/local/bin/server", "/usr/local/bin/server"],
    ["server@1.2.0", "server@1.2.0"]
  ])("prints of %s only %s, because a key can stand in the rest", (endpoint, printed) => {
    const [finding] = drift({ name: "chat.post" }, { name: "chat.post", endpoint });

    expect(finding?.detail).toBe(`endpoint changed: baseline=(none) current=${printed}`);
  });

  it("is quick with a very long text from a manifest", () => {
    const started = process.cpuUsage();
    for (const text of ["-", "a:", "a.", "a@", "a=", "://", "://a", "token", "token='", "x "]) {
      const endpoint = text.repeat(100_000 / text.length);
      drift({ name: "files.read" }, { name: "files.read", endpoint });
    }

    // About a second is usual, and a slow computer needs two or three.
    // A pattern that looks at the same text again and again needs minutes.
    expect(process.cpuUsage(started).user).toBeLessThan(15_000_000);
  });
});

function drift(before: ToolDefinition, after: ToolDefinition) {
  return checkToolDrift({
    baseline: createToolBaseline({ tools: [before] }),
    currentManifest: { tools: [after] }
  }).drifts;
}
