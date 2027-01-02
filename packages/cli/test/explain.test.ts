import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const support = fileURLToPath(
  new URL("../../../policies/starter/support-agent.yaml", import.meta.url)
);
const refund = ["--policy", support, "--agent", "support-agent", "--tool", "stripe.refund"];

describe("explain", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "enforra-explain-"));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function run(...args: string[]) {
    const lines: string[] = [];
    const errors: string[] = [];
    const exitCode = await runCli(["explain", ...args], {
      cwd,
      stdout: { log: (line) => lines.push(line) },
      stderr: { error: (line) => errors.push(line) }
    });
    return { exitCode, text: lines.join("\n"), error: errors.join("\n") };
  }

  it("shows checks in priority order and stops at the first match", async () => {
    const result = await run(...refund, "--args", '{"amount":20}');
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: allow\nRule: allow-small-refunds");
    expect(result.text).toMatch(
      /no +block-large-refunds[\s\S]*no +approve-medium-refunds[\s\S]*yes +allow-small-refunds/
    );
    expect(result.text).toContain("args.amount gt 500");
    expect(result.text).toContain("actual 20");
    expect(result.text).toContain("conditions.all: 1/2 passed");
    expect(result.text).not.toContain("block-account-deletion-production");
    expect(await readdir(cwd)).toEqual([]);
  });

  it("explains a default block without requiring args or context", async () => {
    const result = await run("--policy", support, "--agent", "demo", "--tool", "other");
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: block\nRule: default");
    expect(result.text).toContain("no matching rule");
  });

  it("uses the default path and shows which alternative matched in observe mode", async () => {
    await mkdir(join(cwd, "policies"));
    await writeFile(
      join(cwd, "policies/enforra.yaml"),
      `version: 1
mode: observe
policies:
  - id: "guard\\nforged"
    match: {tool: demo}
    conditions:
      any:
        - {field: context.environment, operator: eq, value: production}
        - {field: args.name, operator: eq, value: staff}
    decision: block
`
    );
    const result = await run(
      "--agent",
      "demo",
      "--tool",
      "demo",
      "--context",
      '{"environment":"production"}',
      "--args",
      '{"name":"guest\\nforged"}'
    );
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: allow");
    expect(result.text).toContain("decision under enforcement is block");
    expect(result.text).toContain("conditions.any: 1/2 passed");
    expect(result.text).toContain("context.environment");
    expect(result.text).toContain("guard\\u{a}forged");
    expect(result.text).not.toContain("\nforged");
  });

  it("redacts sensitive condition values after evaluating the original input", async () => {
    await writeFile(
      join(cwd, "demo.yaml"),
      `version: 1
policies:
  - id: check-field
    match: {tool: demo}
    conditions:
      - {field: args.token, operator: eq, value: example}
      - {field: args.credentials.value, operator: eq, value: nested-example}
    decision: allow
`
    );
    const result = await run(
      "--policy",
      "demo.yaml",
      "--agent",
      "demo",
      "--tool",
      "demo",
      "--args",
      '{"token":"example","credentials":{"value":"nested-example"}}'
    );
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: allow");
    expect(result.text).toContain("[REDACTED]");
    expect(result.text).not.toContain("example");
  });

  it("returns success for a matching block rule", async () => {
    const result = await run(...refund, "--args", '{"amount":501}');
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: block\nRule: block-large-refunds");
    expect(result.text).not.toContain("approve-medium-refunds");
  });

  it("explains a refund that requires approval", async () => {
    const result = await run(...refund, "--args", '{"amount":250}');
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: require_approval\nRule: approve-medium-refunds");
  });

  it("explains a log-only decision without writing a log", async () => {
    const email = fileURLToPath(new URL("../../../policy-packs/email-agent.yaml", import.meta.url));
    const result = await run("--policy", email, "--agent", "email-agent", "--tool", "email.read");
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Decision: log_only\nRule: log-email-read");
    expect(await readdir(cwd)).toEqual([]);
  });

  it.each([
    ["1e400", "Infinity"],
    ["-1e400", "-Infinity"],
    ["[1e400]", '["Infinity"]'],
    ["null", "null"]
  ])("shows the evaluated value of %s", async (raw, shown) => {
    const result = await run(...refund, "--args", `{"amount":${raw}}`);
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain(`(actual ${shown})`);
  });

  it("lists the command and both JSON options in help", async () => {
    const result = await run("--help");
    expect(result.text).toMatch(/explain.*\n.*--args.*--context/);
  });

  it.each(["--agent", "--tool"])("requires %s", async (option) => {
    const result = await run(option === "--tool" ? "--agent" : "--tool", "demo");
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain(option);
  });

  it.each(["{amount: 20}", "[]", "null", "false", "42", '"text"', ""])(
    "rejects %j as a call object",
    async (value) => {
      for (const option of ["--args", "--context"]) {
        const result = await run(...refund, option, value);
        expect(result.exitCode).toBe(1);
        expect(result.text).toBe("");
        expect(result.error).toContain(option);
        expect(result.error).toContain("JSON object");
        expect(result.error).toContain('{"');
      }
    }
  );

  it("reports a missing policy", async () => {
    const result = await run("--agent", "demo", "--tool", "demo");
    expect(result.exitCode).toBe(1);
    expect(result.error).toBe(
      `There is no file ${join(cwd, "policies", "enforra.yaml")}. "npx @enforra/cli init" makes a policy, and --policy names another.`
    );
  });
});
