import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  async function run(files: Record<string, string>, folder = ".", ...args: string[]) {
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(join(cwd, name), contents);
    }
    const lines: string[] = [];
    const exitCode = await runCli(["test", "--folder", folder, ...args], {
      cwd,
      stdout: { log: (line) => lines.push(line) },
      stderr: { error: (line) => lines.push(line) }
    });
    return { exitCode, text: lines.join("\n") };
  }

  it("writes one JUnit suite per policy and keeps the console output", async () => {
    const files = {
      "a&b.yaml": policy,
      "a&b.cases.yaml": cases,
      "other.yml": policy,
      "other-cases.yml": cases
    };
    const original = await run(files);
    expect(original.exitCode).toBe(0);
    expect(await run({}, ".", "--junit", "report.xml")).toEqual(original);
    const xml = await readFile(join(cwd, "report.xml"), "utf8");
    expect(xml.match(/<testsuite /g)).toHaveLength(2);
    expect(xml).toContain('<testsuite name="a&amp;b.yaml" tests="1" failures="0">');
    expect(xml).toContain('<testsuite name="other.yml" tests="1" failures="0">');
  });

  it("includes broken pairs, missing partners and later results in the same report", async () => {
    const files = {
      "a.yaml": policy,
      "b.yaml": "version: 99",
      "b.cases.yaml": cases,
      "c.cases.yaml": cases,
      "d.yaml": policy,
      "d.cases.yaml": cases,
      "d-cases.yml": cases,
      "e.yaml": policy,
      "e.cases.yaml": cases.replace("allow", "block"),
      "f.yaml": policy,
      "f.cases.yaml": cases
    };
    const original = await run(files);
    expect(original.exitCode).toBe(1);
    expect(await run({}, ".", "--junit", "report.xml")).toEqual(original);
    const xml = await readFile(join(cwd, "report.xml"), "utf8");
    expect(xml.match(/<testsuite /g)).toHaveLength(6);
    expect(xml.match(/<failure /g)).toHaveLength(5);
    for (const name of ["a.yaml", "b.yaml", "c.cases.yaml", "d.yaml", "e.yaml"]) {
      expect(xml).toContain(`<testsuite name="${name}" tests="1" failures="1">`);
    }
    expect(xml).toContain("Could not load b.yaml or b.cases.yaml");
    expect(xml).toContain("no test cases");
    expect(xml).toContain("no matching policy");
    expect(xml).toContain("expected decision block, received allow");
    expect(xml).toContain('<testsuite name="f.yaml" tests="1" failures="0">');
  });

  it("shows an empty folder as a failure in JUnit", async () => {
    expect((await run({}, ".", "--junit", "report.xml")).exitCode).toBe(1);
    const xml = await readFile(join(cwd, "report.xml"), "utf8");
    expect(xml).toContain('<failure message="No policies');
  });

  it("protects folder inputs even when a case file has no policy", async () => {
    const result = await run({ "a.cases.yaml": cases }, ".", "--junit", "a.cases.yaml");
    expect(result.exitCode).toBe(1);
    expect(result.text).toContain("must not overwrite");
    expect(await readFile(join(cwd, "a.cases.yaml"), "utf8")).toBe(cases);
  });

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
