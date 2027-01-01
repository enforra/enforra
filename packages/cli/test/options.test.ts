import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

describe("options", () => {
  it.each([
    [["test", "--polcy", "a.yaml"], "Unsupported option for test: --polcy. Did you mean --policy?"],
    [["init", "--froce"], "Unsupported option for init: --froce. Did you mean --force?"],
    [
      ["test", "--policy=a.yaml"],
      "Unsupported option for test: --policy. Use a space instead of '=' after --policy."
    ],
    [
      ["test", "--unknown"],
      "Unsupported option for test: --unknown. It takes --policy, --cases, --folder, --junit, --trace, --json."
    ],
    [["test", "--junit"], "--junit requires a value"],
    [["test", "--folder"], "--folder requires a value"],
    [["test", "--folder", ""], "--folder requires a directory"],
    [["doctor", "--fix"], "Unsupported option for doctor: --fix. It takes none."],
    [
      ["init", "--force=true"],
      "Unsupported option for init: --force. --force does not take a value."
    ],
    [
      ["audit", "verify", "--audit"],
      "Unsupported option for audit verify: --audit. Use --path for audit verification."
    ]
  ])("explains invalid options for %j without running the command", async (args, message) => {
    expect(await run(args)).toEqual({ exitCode: 1, lines: "", errors: message });
  });

  it.each([
    ["init", "somewhere"],
    ["test", "--policy", "a.yaml", "--cases", "a.cases.yaml", "b.cases.yaml"],
    ["report", "logs/archive.jsonl"],
    ["audit", "verify", "logs/archive.jsonl"],
    ["drift", "baseline", "tools.json"],
    ["drift", "check", "--tools", "tools.json", "more-tools.json"],
    ["doctor", "somewhere"]
  ])("%s refuses a word that it does not use", async (...args) => {
    const result = await run(args);

    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain(`Unexpected argument for`);
    expect(result.errors).toContain(args.at(-1));
  });

  it.each([
    ["test", "--cases", "a.yaml", "--cases", "b.yaml"],
    ["test", "--folder", "a", "--folder", "b"],
    ["audit", "verify", "--path", "a.jsonl", "--path", "b.jsonl"],
    ["drift", "check", "--tools", "a.json", "--tools", "b.json"]
  ])("%s refuses the same option twice", async (...args) => {
    const result = await run(args);

    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("can be used only once");
  });

  it.each([
    ["init", "--forse"],
    ["test", "-v"],
    ["drift", "check", "--tool", "a.json"],
    ["doctor", "--fix"]
  ])("%s refuses an option that it does not know", async (...args) => {
    const result = await run(args);

    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("Unsupported option for");
  });

  it.each([
    ["--policy", "a.yaml"],
    ["--cases", "a.cases.yaml"],
    ["--json"],
    ["--trace"],
    ["--junit", "report.xml"]
  ])("rejects --folder with %s", async (...args) => {
    const result = await run(["test", "--folder", ".", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("--folder cannot be combined");
    expect(result.errors).toContain(args[0]);
  });

  it("audit verify says nothing about another log than the one that was named", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "enforra-options-"));
    await writeFile(join(cwd, "archive.jsonl"), "broken\n", "utf8");

    const result = await run(["audit", "verify", "archive.jsonl"], cwd);

    expect(result.exitCode).toBe(1);
    expect(result.lines).not.toContain("valid");
    expect(result.errors).toContain("It takes --path, --json.");
  });

  it("help lists the options of every command", async () => {
    const { lines } = await run(["--help"]);

    for (const option of [
      "--force",
      "--folder",
      "--junit",
      "--trace",
      "--since",
      "--path",
      "--out",
      "--risk-profile"
    ]) {
      expect(lines).toContain(option);
    }
  });
});

async function run(
  args: string[],
  cwd = tmpdir()
): Promise<{ exitCode: number; lines: string; errors: string }> {
  const lines: string[] = [];
  const errors: string[] = [];
  const exitCode = await runCli(args, {
    cwd,
    stdout: { log: (line: string) => lines.push(line) },
    stderr: { error: (line: string) => errors.push(line) }
  });
  return { exitCode, lines: lines.join("\n"), errors: errors.join("\n") };
}
