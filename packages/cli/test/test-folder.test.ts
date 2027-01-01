import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const policy = `version: 1
policies:
  - id: read
    match: { tool: file.read }
    decision: allow
`;

const cases = `version: 1
cases:
  - name: read a file
    input: { agent: demo, tool: file.read, args: {} }
    expect: { decision: allow }
`;

describe("test --folder", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "enforra-folder-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function run(files: Record<string, string>, folder = ".") {
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(join(cwd, name), contents);
    }
    const lines: string[] = [];
    const exitCode = await runCli(["test", "--folder", folder], {
      cwd,
      stdout: { log: (line) => lines.push(line) },
      stderr: { error: (line) => lines.push(line) }
    });
    return { exitCode, text: lines.join("\n") };
  }

  it("runs both naming conventions in order and ignores subfolders and other files", async () => {
    await mkdir(join(cwd, "nested.yaml"));
    const { exitCode, text } = await run({
      "policy.yml": policy,
      "policy-cases.yml": cases,
      "email.yaml": policy,
      "email.cases.yaml": cases,
      "nested.yaml/ignored.yaml": policy,
      "README.md": "notes"
    });
    expect(exitCode).toBe(0);
    expect(text).toContain("PASS  email.yaml: 1 case\nPASS  policy.yml: 1 case");
    expect(text).toContain("2 of 2 policies passed");
  });

  it("reports failed cases and escapes line breaks in names", async () => {
    const { exitCode, text } = await run({
      "a.yml": policy,
      "a.cases.yaml": cases.replace("read a file", '"read\\nPASS"').replace("allow", "block")
    });
    expect(exitCode).toBe(1);
    expect(text).toContain("FAIL  a.yml");
    expect(text).toContain("read\\u{a}PASS: expected decision block, received allow");
  });

  it("reports policies without cases and cases without policies", async () => {
    const { exitCode, text } = await run({ "a.yaml": policy, "b-cases.yaml": cases });
    expect(exitCode).toBe(1);
    expect(text).toContain("FAIL  a.yaml: no test cases");
    expect(text).toContain("FAIL  b-cases.yaml: no matching policy");
  });

  it("fails for orphan cases even if every policy passes", async () => {
    const { exitCode, text } = await run({
      "a.yaml": policy,
      "a.cases.yaml": cases,
      "other.cases.yaml": cases
    });
    expect(exitCode).toBe(1);
    expect(text).toContain("PASS  a.yaml");
    expect(text).toContain("FAIL  other.cases.yaml");
  });

  it("continues after invalid policies and invalid cases", async () => {
    const { exitCode, text } = await run({
      "a.yaml": "version: 99",
      "a.cases.yaml": cases,
      "b.yaml": policy,
      "b.cases.yaml": "version: 1\ncases: []",
      "c.yaml": policy,
      "c.cases.yaml": cases
    });
    expect(exitCode).toBe(1);
    expect(text).toContain("FAIL  a.yaml:");
    expect(text).toContain("FAIL  b.yaml:");
    expect(text).toContain("PASS  c.yaml");
    expect(text).toContain("1 of 3 policies passed");
  });

  it("fails when there are no policies", async () => {
    const { exitCode, text } = await run({});
    expect(exitCode).toBe(1);
    expect(text).toContain("No policies");
  });

  it("fails when the folder does not exist", async () => {
    const { exitCode, text } = await run({}, "missing");
    expect(exitCode).toBe(1);
    expect(text).toContain("missing");
  });

  it("escapes control characters in file names", async () => {
    const { exitCode, text } = await run({ "a\u2028PASS.yaml": policy });
    expect(exitCode).toBe(1);
    expect(text).toContain("a\\u{2028}PASS.yaml");
  });

  it("reports duplicate policies with the same stem", async () => {
    const { exitCode, text } = await run({
      "a.yaml": policy,
      "a.yml": policy,
      "a.cases.yaml": cases
    });
    expect(exitCode).toBe(1);
    expect(text).toContain("ambiguous");
    expect(text).toContain("0 of 2 policies passed");
  });

  it("does not silently choose between two case files", async () => {
    const { exitCode, text } = await run({
      "a.yaml": policy,
      "a.cases.yaml": cases,
      "a-cases.yml": cases
    });
    expect(exitCode).toBe(1);
    expect(text).toContain("a.cases.yaml");
    expect(text).toContain("a-cases.yml");
  });
});
