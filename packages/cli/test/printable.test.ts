import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const forged = "files.read\n\nNo drift detected.\n\u001b[8m`@everyone";

describe.each(["text", "markdown"])("a name from somebody else in a report as %s", (format) => {
  it("cannot forge a line of a drift check", async () => {
    const tools = { tools: [{ name: forged, permissions: ["admin\nTotal:  0"] }] };
    const lines = await run(["drift", "check", "--tools", "tools.json", "--format", format], {
      "tools.json": JSON.stringify(tools),
      "baseline.json": JSON.stringify({ version: 1, tools: [{ name: forged, fingerprint: "x" }] })
    });

    expect(lines.filter((line) => line.includes("permissions_expanded"))).toHaveLength(1);
    expectNothingForged(lines);
  });

  it("cannot forge a line of an audit report", async () => {
    const event = {
      agent: forged,
      tool: "t",
      decision: "block",
      reason: "x\nBlocked: 0",
      matchedPolicyId: "rule\nBlocked: 0"
    };
    const lines = await run(["report", "--format", format], {
      "audit.jsonl": `${JSON.stringify({ id: "1", timestamp: "2026-01-01T00:00:00Z", ...event })}\n`
    });

    expect(lines.join("\n")).toContain("files.read\\u{a}");
    expectNothingForged(lines);
  });
});

function expectNothingForged(lines: string[]): void {
  expect(lines.filter((line) => /^(No drift|Total: {2}0|Blocked: 0)/.test(line))).toEqual([]);
  expect(lines.join("")).not.toContain("\u001b");
}

async function run(args: string[], files: Record<string, string>): Promise<string[]> {
  const cwd = await mkdtemp(join(tmpdir(), "enforra-report-"));
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(cwd, name), contents, "utf8");
  }

  const output: string[] = [];
  const console = { log: (text: string) => output.push(text), error: () => undefined };
  const file = args[0] === "drift" ? ["--baseline", "baseline.json"] : ["--audit", "audit.jsonl"];
  await runCli([...args, ...file], { cwd, stdout: console, stderr: console });
  return output.join("\n").split("\n");
}
