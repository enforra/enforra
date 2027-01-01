import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

describe("test --junit", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "enforra-junit-"));
    await runCli(["init"], { cwd, stdout: { log: () => {} } });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function run(...args: string[]) {
    const lines: string[] = [];
    const errors: string[] = [];
    const exitCode = await runCli(["test", ...args], {
      cwd,
      stdout: { log: (line) => lines.push(line) },
      stderr: { error: (line) => errors.push(line) }
    });
    return { exitCode, lines, errors };
  }

  it("writes passing cases without changing the normal output", async () => {
    await writeFile(join(cwd, "report.xml"), "previous report");
    const original = await run();
    expect(original.exitCode).toBe(0);
    expect(await run("--junit", "report.xml")).toEqual(original);
    const xml = await readFile(join(cwd, "report.xml"), "utf8");
    expect(xml).not.toContain("previous report");
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('failures="0"');
    expect(xml).toContain("<testcase ");
    expect(xml).not.toContain("<failure ");
  });

  it("counts each failed case once, escapes XML and preserves JSON and trace output", async () => {
    const input = { agent: "demo", tool: 'a&"b', args: { note: "omit this payload" } };
    await writeFile(
      join(cwd, "demo.yaml"),
      JSON.stringify({
        version: 1,
        policies: [{ id: "read", match: { tool: input.tool }, decision: "allow" }]
      })
    );
    await writeFile(
      join(cwd, "cases.yaml"),
      JSON.stringify({
        version: 1,
        cases: [
          { name: 'a & b <c> "d"\u0007 🌍', input, expect: { decision: "allow" } },
          { name: "failure", input, expect: { decision: "block", matchedPolicyId: 'a<&"b' } }
        ]
      })
    );
    const args = ["--policy", "demo.yaml", "--cases", "cases.yaml", "--json", "--trace"];
    const original = await run(...args);
    expect(original.exitCode).toBe(1);
    const path = join(cwd, "report.xml");
    expect(await run(...args, "--junit", path)).toEqual(original);
    const xml = await readFile(path, "utf8");
    expect(xml).toContain('tests="2" failures="1"');
    expect(xml).toContain(
      '<testcase classname="a&amp;&quot;b" name="a &amp; b &lt;c&gt; &quot;d&quot; 🌍"/>'
    );
    expect(xml).toContain('<failure message="expected decision block, received allow');
    expect(xml).toContain("expected matchedPolicyId a&lt;&amp;&quot;b, received read");
    expect(xml).not.toContain("omit this payload");
  });

  it("reports a write failure even if the tests passed", async () => {
    const result = await run("--junit", ".");
    expect(result.exitCode).toBe(1);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("does not overwrite an input file through another name", async () => {
    const policy = join(cwd, "policies/enforra.yaml");
    const original = await readFile(policy, "utf8");
    await link(policy, join(cwd, "report.xml"));
    const result = await run("--junit", "report.xml");
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("--junit must not overwrite the policy or cases file.");
    expect(await readFile(policy, "utf8")).toBe(original);
  });
});
