import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createLocalAuditLogger } from "@enforra/local-audit";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const fixtureAuditPath = fileURLToPath(new URL("./fixtures/audit.jsonl", import.meta.url));

describe("cli", () => {
  it.each([
    [["reprot", "--audit", "private.jsonl"], "Unknown command: reprot. Did you mean report?"],
    [["lnt"], "Unknown command: lnt. Did you mean lint?"],
    [["unrelated"], "Unknown command: unrelated."],
    [["drift", "chek"], "Unknown command: drift chek. Did you mean drift check?"],
    [["audit", "verfy"], "Unknown command: audit verfy. Did you mean audit verify?"],
    [["drift"], "Unknown command: drift. Available commands: drift baseline, drift check."],
    [
      ["drift", "--tools"],
      "Unknown command: drift. Available commands: drift baseline, drift check."
    ],
    [["audit"], "Unknown command: audit. Available commands: audit verify."],
    [["drift", "unknown"], "Unknown command: drift unknown."]
  ])("gives concise guidance for %j on stderr", async (args, message) => {
    const output = createOutput();
    expect(await runCli(args, output)).toBe(1);
    expect(output.lines).toEqual([]);
    expect(output.errors).toEqual([message, 'Run "npx @enforra/cli --help" to see all commands.']);
  });

  it("lists lint in help and reports a missing policy on stderr", async () => {
    const cwd = await createTempDir();
    const output = createOutput();
    await runCli(["--help"], { cwd, ...output });
    expect(output.lines.join("\n")).toMatch(/lint +Find.*\n.*--json/);
    expect(await runCli(["lint", "--policy", "missing.yaml"], { cwd, ...output })).toBe(1);
    expect(output.errors.join("\n")).toContain("missing.yaml");
  });

  it("lint checks the default policy and exits with 0 when clean", async () => {
    const cwd = await createTempDir();
    const output = createOutput();
    await runCli(["init"], { cwd, ...output });
    expect(await runCli(["lint"], { cwd, ...output })).toBe(0);
    expect(output.lines).toContain("  No issues found.");
  });

  it("lint --json returns an empty list for a clean policy and no output on file errors", async () => {
    const cwd = await createTempDir();
    const output = createOutput();
    expect(await runCli(["lint", "--json"], { cwd, ...output })).toBe(1);
    expect(output.lines).toEqual([]);
    expect(output.errors.join("\n")).toContain("enforra.yaml");

    await runCli(["init"], { cwd, ...createOutput() });
    const clean = createOutput();
    expect(await runCli(["lint", "--json"], { cwd, ...clean })).toBe(0);
    expect(JSON.parse(clean.lines.join("\n"))).toEqual({
      file: "policies/enforra.yaml",
      findings: []
    });
    expect(clean.errors).toEqual([]);
  });

  it("lint reports unreachable rules and duplicate IDs on separate lines", async () => {
    const cwd = await createTempDir();
    await writeFile(
      join(cwd, "refund.yaml"),
      `version: 1
policies:
  - id: approve-medium-refunds
    match: { tool: stripe.refund }
    conditions: [{field: args.amount, operator: gt, value: 50}]
    decision: require_approval
  - id: block-large-refunds
    match: { tool: stripe.refund }
    conditions: [{field: args.amount, operator: gt, value: 500}]
    decision: block
  - id: "duplicate\\nforged"
    match: {tool: a}
    decision: allow
  - id: "duplicate\\nforged"
    match: {tool: b}
    decision: allow
`
    );
    const output = createOutput();
    expect(await runCli(["lint", "--policy", "refund.yaml"], { cwd, ...output })).toBe(1);
    const text = output.lines.join("\n");
    expect(text).toContain("block-large-refunds never decides because approve-medium-refunds");
    expect(text).toContain("duplicate rule ID: duplicate\\u{a}forged");
    expect(output.errors).toEqual([]);

    const json = createOutput();
    expect(await runCli(["lint", "--policy", "refund.yaml", "--json"], { cwd, ...json })).toBe(1);
    expect(json.errors).toEqual([]);
    expect(JSON.parse(json.lines.join("\n"))).toEqual({
      file: "refund.yaml",
      findings: [
        { kind: "duplicate", id: "duplicate\nforged" },
        { kind: "shadowed", id: "block-large-refunds", by: "approve-medium-refunds" }
      ]
    });
  });

  it("treats help as --help", async () => {
    const output = createOutput();
    const expected = createOutput();
    await runCli(["--help"], expected);
    expect(await runCli(["help"], output)).toBe(0);
    expect(output.lines).toEqual(expected.lines);
    expect(output.errors).toEqual([]);
  });

  it.each(["--version", "-v"])(
    "%s prints the version of package.json and nothing else",
    async (flag) => {
      const output = createOutput();
      const manifest = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8")
      ) as { version: string };

      const exitCode = await runCli([flag], { stdout: output.stdout, stderr: output.stderr });

      expect(exitCode).toBe(0);
      expect(output.lines).toEqual([manifest.version]);
      expect(output.errors).toEqual([]);
    }
  );

  it("names --version in the help text", async () => {
    const output = createOutput();

    await runCli(["--help"], { stdout: output.stdout });

    expect(output.lines.join("\n")).toContain("--version");
  });

  it("keeps --version after another command an error", async () => {
    const output = createOutput();

    const exitCode = await runCli(["test", "--version"], {
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
  });

  it("init creates starter files", async () => {
    const dir = await createTempDir();
    const output = createOutput();

    const exitCode = await runCli(["init"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    await expect(readFile(join(dir, "policies/enforra.yaml"), "utf8")).resolves.toContain(
      "block-production-customer-delete"
    );
    await expect(readFile(join(dir, "policies/enforra.cases.yaml"), "utf8")).resolves.toContain(
      "blocks production customer delete"
    );
    expect(output.lines.join("\n")).toContain("Created:");
  });

  it("init does not overwrite existing files without --force", async () => {
    const dir = await createTempDir();
    const policyPath = join(dir, "policies/enforra.yaml");
    const casesPath = join(dir, "policies/enforra.cases.yaml");
    await mkdir(join(dir, "policies"), { recursive: true });
    await writeFile(policyPath, "existing policy", "utf8");
    await writeFile(casesPath, "existing cases", "utf8");
    const output = createOutput();

    const exitCode = await runCli(["init"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    await expect(readFile(policyPath, "utf8")).resolves.toBe("existing policy");
    await expect(readFile(casesPath, "utf8")).resolves.toBe("existing cases");
  });

  it("init overwrites existing files with --force", async () => {
    const dir = await createTempDir();
    const policyPath = join(dir, "policies/enforra.yaml");
    await mkdir(join(dir, "policies"), { recursive: true });
    await writeFile(policyPath, "existing policy", "utf8");

    const exitCode = await runCli(["init", "--force"], { cwd: dir, stdout: createOutput().stdout });

    expect(exitCode).toBe(0);
    await expect(readFile(policyPath, "utf8")).resolves.toContain(
      "block-production-customer-delete"
    );
  });

  it("test command passes valid cases", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await runCli(["init"], { cwd: dir, stdout: createOutput().stdout });

    const exitCode = await runCli(["test"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Policy test results");
    expect(output.lines.join("\n")).toContain("PASS  blocks production customer delete");
    expect(output.lines.join("\n")).toContain("4 passed, 0 failed");
  });

  it("test command resolves relative --policy and --cases from cwd", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    const policyDir = join(dir, "custom");
    const policyPath = join(policyDir, "policy.yaml");
    const casesPath = join(policyDir, "cases.yaml");

    await mkdir(policyDir, { recursive: true });
    await writeFile(policyPath, starterPolicy(), "utf8");
    await writeFile(casesPath, starterCases(), "utf8");

    const exitCode = await runCli(
      ["test", "--policy", relative(dir, policyPath), "--cases", relative(dir, casesPath)],
      { cwd: dir, stdout: output.stdout }
    );

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("4 passed, 0 failed");
  });

  it("test command accepts an absolute --policy path", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    const policyDir = join(dir, "custom");
    const policyPath = join(policyDir, "policy.yaml");

    await mkdir(join(dir, "policies"), { recursive: true });
    await mkdir(policyDir, { recursive: true });
    await writeFile(policyPath, starterPolicy(), "utf8");
    await writeFile(join(dir, "policies/enforra.cases.yaml"), starterCases(), "utf8");

    const exitCode = await runCli(["test", "--policy", policyPath], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("4 passed, 0 failed");
  });

  it("test command accepts an absolute --cases path", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    const casesDir = join(dir, "custom");
    const casesPath = join(casesDir, "cases.yaml");

    await mkdir(join(dir, "policies"), { recursive: true });
    await mkdir(casesDir, { recursive: true });
    await writeFile(join(dir, "policies/enforra.yaml"), starterPolicy(), "utf8");
    await writeFile(casesPath, starterCases(), "utf8");

    const exitCode = await runCli(["test", "--cases", casesPath], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("4 passed, 0 failed");
  });

  it("test command exits non-zero for failing cases", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await writePolicyFiles(
      dir,
      starterPolicy(),
      `version: 1
cases:
  - name: wrong expected decision
    input:
      agent: ops-agent
      tool: db.deleteTable
      args:
        table: customers
      context:
        environment: production
    expect:
      decision: allow
`
    );

    const exitCode = await runCli(["test"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.lines.join("\n")).toContain("0 passed, 1 failed");
    expect(output.errors.join("\n")).toContain("expected decision allow, received block");
  });

  it("test command names each mistake in a policy file on a line of its own", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await writePolicyFiles(
      dir,
      `version: 1
policies:
  - id: block-large-refunds
    match: { tool: "stripe.*" }
    conditions:
      - { field: amount, operator: gt, value: 500 }
      - { field: args.reason, operator: equals, value: fraud }
    decision: block
`,
      starterCases()
    );

    const exitCode = await runCli(["test"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.lines).toEqual([]);
    expect(output.errors.join("\n").split("\n")).toEqual([
      expect.stringMatching(/enforra\.yaml has mistakes:$/),
      '  policies[0].match.tool: patterns are not supported: use the exact name, or "*" for all',
      '  policies[0].conditions[0].field: field must start with "args." or "context.", received "amount"',
      expect.stringMatching(/^ {2}policies\[0\]\.conditions\[1\]\.operator: .*expected one of "eq"/)
    ]);
  });

  it("audit verify passes valid hash-chain log", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });
    const output = createOutput();

    await logger.append({
      agent: "ops-agent",
      tool: "db.deleteTable",
      decision: "block",
      matchedPolicyId: "block-production-customer-delete",
      status: "blocked",
      args: { table: "customers" }
    });

    const exitCode = await runCli(["audit", "verify"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Audit verification: valid");
    expect(output.lines.join("\n")).toContain("Events checked: 1");
  });

  it("audit verify accepts an absolute --path", async () => {
    const dir = await createTempDir();
    const auditDir = join(dir, "logs");
    const auditPath = join(auditDir, "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });
    const output = createOutput();

    await logger.append({
      agent: "ops-agent",
      tool: "db.deleteTable",
      decision: "block",
      matchedPolicyId: "block-production-customer-delete",
      status: "blocked",
      args: { table: "customers" }
    });

    const exitCode = await runCli(["audit", "verify", "--path", auditPath], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Audit verification: valid");
  });

  it("audit verify fails invalid log", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });
    const output = createOutput();

    await logger.append({
      agent: "ops-agent",
      tool: "db.deleteTable",
      decision: "block",
      status: "blocked",
      args: { table: "customers" }
    });

    const event = JSON.parse((await readFile(auditPath, "utf8")).trim()) as {
      argsRedacted: { table: string };
    };
    event.argsRedacted.table = "orders";
    await writeFile(auditPath, `${JSON.stringify(event)}\n`, "utf8");

    const exitCode = await runCli(["audit", "verify"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(1);
    expect(output.lines.join("\n")).toContain("Audit verification: invalid");
    expect(output.lines.join("\n")).toContain("First invalid line: 1");
  });

  it("audit verify --json reports a valid log", async () => {
    const cwd = await createTempDir();
    const logger = createLocalAuditLogger(join(cwd, ".enforra/audit.jsonl"), {
      integrity: "hash_chain"
    });
    await logger.append({
      agent: "ops-agent",
      tool: "db.deleteTable",
      decision: "block",
      status: "blocked",
      args: {}
    });
    const output = createOutput();

    expect(await runCli(["audit", "verify", "--json"], { cwd, ...output })).toBe(0);
    expect(JSON.parse(output.lines.join("\n"))).toEqual({ valid: true, eventsChecked: 1 });
    expect(output.errors).toEqual([]);
  });

  it("audit verify --json identifies the first changed event at a custom path", async () => {
    const cwd = await createTempDir();
    const path = join(cwd, "custom.jsonl");
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    for (const tool of ["db.read", "db.deleteTable"]) {
      await logger.append({
        agent: "ops-agent",
        tool,
        decision: "block",
        status: "blocked",
        args: {}
      });
    }
    const log = await readFile(path, "utf8");
    await writeFile(path, log.replace("db.deleteTable", "db.update"));
    const output = createOutput();

    expect(await runCli(["audit", "verify", "--json", "--path", path], { cwd, ...output })).toBe(1);
    expect(JSON.parse(output.lines.join("\n"))).toEqual({
      valid: false,
      eventsChecked: 1,
      firstInvalidLine: 2,
      reason: "audit event hash mismatch"
    });
    expect(output.errors).toEqual([]);
  });

  it("audit verify --json reports a missing log on stdout", async () => {
    const cwd = await createTempDir();
    const output = createOutput();

    expect(
      await runCli(["audit", "verify", "--path", "missing.jsonl", "--json"], { cwd, ...output })
    ).toBe(1);
    expect(JSON.parse(output.lines.join("\n"))).toEqual({
      valid: false,
      eventsChecked: 0,
      reason: "Audit log not found"
    });
    expect(output.errors).toEqual([]);
  });

  it("audit verify keeps missing log instructions on stderr without --json", async () => {
    const cwd = await createTempDir();
    const output = createOutput();

    expect(await runCli(["audit", "verify"], { cwd, ...output })).toBe(1);
    expect(output.lines).toEqual([]);
    expect(output.errors).toEqual([
      `Audit log not found: ${join(cwd, ".enforra/audit.jsonl")}`,
      "Run an Enforra-protected tool call first, then try again."
    ]);
  });

  it("audit verify does not call an ordinary log invalid", async () => {
    const dir = await createTempDir();
    const logger = createLocalAuditLogger(join(dir, ".enforra/audit.jsonl"));
    const output = createOutput();

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });
    const exitCode = await runCli(["audit", "verify"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(1);
    expect(output.lines.join("\n")).toContain("Audit verification: not possible");
    expect(output.lines.join("\n")).toContain('auditIntegrity: "hash_chain"');
    expect(output.lines.join("\n")).not.toContain("invalid");
  });

  it("audit verify rejects report-only --audit option", async () => {
    const dir = await createTempDir();
    const output = createOutput();

    const exitCode = await runCli(["audit", "verify", "--audit", "audit.jsonl"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.errors.join("\n")).toContain("Unsupported option for audit verify: --audit");
    expect(output.errors.join("\n")).toContain("Use --path for audit verification.");
  });

  it("report exits non-zero when the audit file is missing", async () => {
    const dir = await createTempDir();
    const output = createOutput();

    const exitCode = await runCli(["report"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.errors.join("\n")).toContain("Audit log not found:");
  });

  it("report accepts --audit", async () => {
    const output = createOutput();

    const exitCode = await runCli(["report", "--audit", fixtureAuditPath], {
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Total events: 4");
  });

  it("report rejects audit verify --path option", async () => {
    const output = createOutput();

    const exitCode = await runCli(["report", "--path", fixtureAuditPath], {
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.errors.join("\n")).toContain("Unsupported option for report: --path");
    expect(output.errors.join("\n")).toContain("Use --audit for audit reports.");
  });

  it("report returns zero events for an empty audit file", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await mkdir(join(dir, ".enforra"), { recursive: true });
    await writeFile(auditPath, "", "utf8");

    const exitCode = await runCli(["report"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Total events: 0");
    expect(output.lines.join("\n")).toContain("Allowed: 0");
  });

  it("report counts decisions from valid JSONL", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      auditEvent({ decision: "allow", status: "decision_logged" }),
      auditEvent({ decision: "block", status: "blocked" }),
      auditEvent({ decision: "require_approval", status: "pending_approval" }),
      auditEvent({ decision: "log_only", status: "logged" })
    ]);

    const exitCode = await runCli(["report"], { cwd: dir, stdout: output.stdout });
    const text = output.lines.join("\n");

    expect(exitCode).toBe(0);
    expect(text).toContain("Total events: 4");
    expect(text).toContain("Allowed: 1");
    expect(text).toContain("Blocked: 1");
    expect(text).toContain("Required approval: 1");
    expect(text).toContain("Logged only: 1");
  });

  it("non-report commands reject report-only --audit option", async () => {
    const dir = await createTempDir();
    const output = createOutput();

    const exitCode = await runCli(["test", "--audit", "audit.jsonl"], {
      cwd: dir,
      stdout: output.stdout,
      stderr: output.stderr
    });

    expect(exitCode).toBe(1);
    expect(output.errors.join("\n")).toContain("Unsupported option for test: --audit");
  });

  it("report skips malformed JSONL lines and reports the count", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [auditEvent({ decision: "block", status: "blocked" })]);
    await writeFile(auditPath, `${await readFile(auditPath, "utf8")}not-json\n`, "utf8");

    const exitCode = await runCli(["report"], { cwd: dir, stdout: output.stdout });
    const text = output.lines.join("\n");

    expect(exitCode).toBe(0);
    expect(text).toContain("Total events: 1");
    expect(text).toContain("Skipped malformed lines: 1");
  });

  it("report filters by agent", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      auditEvent({ agent: "coding-agent", decision: "block", status: "blocked" }),
      auditEvent({ agent: "support-agent", decision: "allow", status: "decision_logged" })
    ]);

    const exitCode = await runCli(["report", "--agent", "coding-agent"], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Total events: 1");
    expect(output.lines.join("\n")).toContain("coding-agent: 1");
    expect(output.lines.join("\n")).not.toContain("support-agent: 1");
  });

  it("report filters by tool", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      auditEvent({ tool: "filesystem.read", decision: "block", status: "blocked" }),
      auditEvent({ tool: "terminal.run", decision: "allow", status: "decision_logged" })
    ]);

    const exitCode = await runCli(["report", "--tool", "filesystem.read"], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Total events: 1");
    expect(output.lines.join("\n")).toContain("filesystem.read: 1");
    expect(output.lines.join("\n")).not.toContain("terminal.run: 1");
  });

  it("report filters by decision", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      auditEvent({ decision: "block", status: "blocked" }),
      auditEvent({ decision: "allow", status: "decision_logged" })
    ]);

    const exitCode = await runCli(["report", "--decision", "block"], {
      cwd: dir,
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Total events: 1");
    expect(output.lines.join("\n")).toContain("Blocked: 1");
    expect(output.lines.join("\n")).toContain("Allowed: 0");
  });

  it.each([
    ["Node", { tool: "refunds.create", matchedPolicyId: "allow-refunds" }],
    ["Python", { tool_name: "refunds.create", matched_policy_id: "allow-refunds" }]
  ])("report counts a call once, although %s writes two events for it", async (_name, names) => {
    const output = await reportOf([
      { agent: "support", ...names, decision: "allow", status: "decision_logged" },
      { agent: "support", ...names, decision: "allow", status: "decision_logged" },
      { agent: "support", ...names, decision: "allow", status: "failed" },
      { agent: "support", ...names, decision: "allow", status: "executed" },
      { agent: "support", ...names, decision: "block", status: "blocked" }
    ]);

    expect(output.text).toContain("Total events: 5\nTotal calls: 3\nAllowed: 2\nBlocked: 1");
    expect(output.text).toContain("Ended with an error: 1");
    expect(output.text).toContain("Top agents:\nsupport: 3");
    expect(output.text).toContain("Top tools:\nrefunds.create: 3");
    expect(output.json.calls).toMatchObject({ total: 3, allow: 2, block: 1, failed: 1 });
    expect(output.json.summary).toMatchObject({ total: 5, allow: 4, block: 1 });
  });

  it("report says which rules decided, and how many calls no rule knew", async () => {
    const small = { decision: "allow", matchedPolicyId: "small|refunds" };
    const large = { decision: "block", matched_policy_id: "large-refunds", status: "blocked" };
    const unknown = { decision: "block", matchedPolicyId: undefined, status: "blocked" };
    const output = await reportOf([
      auditEvent({ ...small, status: "decision_logged" }),
      auditEvent({ ...small, status: "executed" }),
      auditEvent({ ...small, status: "decision_logged" }),
      auditEvent({ ...small, status: "executed" }),
      auditEvent({ ...large, matchedPolicyId: undefined }),
      auditEvent(unknown)
    ]);

    expect(output.text).toContain(
      "Top rules:\nsmall|refunds: 2\nlarge-refunds: 1\nno rule, the default decided: 1\n\n"
    );
    expect(output.markdown).toContain(
      [
        "## Top Rules",
        "",
        "| Rule | Count |",
        "| --- | ---: |",
        "| `small\\|refunds` | 2 |",
        "| `large-refunds` | 1 |",
        "| no rule, the default decided | 1 |",
        "",
        ""
      ].join("\n")
    );
    expect(output.json.calls).toMatchObject({
      total: 4,
      rules: { "small|refunds": 2, "large-refunds": 1 },
      withoutRule: 1
    });
  });

  it("report about a log without any rule", async () => {
    const output = await reportOf([auditEvent({ matchedPolicyId: undefined })]);

    expect(output.text).toContain("Top rules:\nno rule, the default decided: 1\n\n");
    expect(output.markdown).toContain(
      "| Rule | Count |\n| --- | ---: |\n| no rule, the default decided | 1 |\n\n"
    );
    expect(output.json.calls).toMatchObject({ rules: {}, withoutRule: 1 });
  });

  it("report about an empty log has no rules", async () => {
    const output = await reportOf([]);

    expect(output.text).toContain("Top rules:\n(none)\n\n");
    expect(output.markdown).toContain("## Top Rules\n\n(none)\n\n");
  });

  it("report counts a call whose first event is missing", async () => {
    const output = await reportOf([
      auditEvent({ status: "executed" }),
      auditEvent({ tool: "github.create_issue", decision: "log_only", status: "logged" })
    ]);

    expect(output.json.calls).toMatchObject({ total: 2, allow: 1, log_only: 1 });
  });

  it("report shows what observe mode let run", async () => {
    const observed = {
      agent: "support",
      tool: "refunds.create",
      decision: "allow",
      observed_decision: "block",
      matchedPolicyId: "block-refunds"
    };
    const events = [
      { ...observed, status: "decision_logged" },
      { ...observed, status: "executed" },
      { ...auditEvent(), observed_decision: "allow" }
    ];
    const everything = await reportOf(events);
    const onlyBlocked = await reportOf(events, "--decision", "block");

    expect(everything.text).toContain("Allowed: 2\nBlocked: 0");
    expect(everything.text).toContain("Would have been blocked: 1");
    expect(everything.text).toContain(
      "Ran only because of observe mode:\n* support refunds.create\n  matched policy: block-refunds"
    );
    expect(everything.markdown).toContain("## Ran Only Because Of Observe Mode");
    expect(onlyBlocked.json.calls).toMatchObject({ total: 1, allow: 1, wouldHaveBlocked: 1 });
  });

  it.each(["12/06/2026", "last week 3", "2026-02-31", "2026-13-01", "2026", ""])(
    "report refuses --since %j instead of guessing a date",
    async (since) => {
      const output = createOutput();

      const exitCode = await runCli(["report", "--audit", fixtureAuditPath, "--since", since], {
        stdout: output.stdout,
        stderr: output.stderr
      });

      expect(exitCode).toBe(1);
      expect(output.errors.join("\n")).toContain("--since must be a valid ISO date");
    }
  );

  it("report since filter excludes missing and invalid timestamps", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      auditEvent({ timestamp: "2026-06-12T10:29:59.000Z", tool: "filesystem.old" }),
      auditEvent({ timestamp: "2026-06-12T10:30:00.000Z", tool: "filesystem.new" }),
      auditEvent({ timestamp: "not-a-date", tool: "filesystem.invalid" }),
      auditEvent({ timestamp: undefined, tool: "filesystem.missing" })
    ]);

    const exitCode = await runCli(["report", "--since", "2026-06-12T10:30:00.000Z"], {
      cwd: dir,
      stdout: output.stdout
    });
    const text = output.lines.join("\n");

    expect(exitCode).toBe(0);
    expect(text).toContain("Total events: 1");
    expect(text).toContain("filesystem.new: 1");
    expect(text).not.toContain("filesystem.old");
    expect(text).not.toContain("filesystem.invalid");
    expect(text).not.toContain("filesystem.missing");
  });

  it("report --until ends the window, for a date, a timestamp and a duration", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const recent = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await writeAuditLog(auditPath, [
      auditEvent({ timestamp: "2026-06-11T23:59:59.000Z", tool: "t.before" }),
      auditEvent({ timestamp: "2026-06-12T10:30:00.000Z", tool: "t.inside" }),
      auditEvent({ timestamp: "2026-06-12T23:59:59.000Z", tool: "t.lateday" }),
      auditEvent({ timestamp: "2026-06-13T00:00:00.000Z", tool: "t.after" }),
      auditEvent({ timestamp: recent, tool: "t.recent" }),
      auditEvent({ timestamp: "not-a-date", tool: "t.invalid" }),
      auditEvent({ timestamp: undefined, tool: "t.missing" })
    ]);
    const tools = async (...args: string[]): Promise<string[]> => {
      const output = createOutput();
      const exitCode = await runCli(["report", "--format", "json", ...args], {
        cwd: dir,
        stdout: output.stdout
      });
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(output.lines.join("\n")) as { events: Array<{ tool?: string }> };
      return parsed.events.map((event) => event.tool ?? "").sort();
    };

    await expect(
      tools("--since", "2026-06-12T10:00:00Z", "--until", "2026-06-12T11:00:00Z")
    ).resolves.toEqual(["t.inside"]);
    await expect(tools("--since", "2026-06-12", "--until", "2026-06-12")).resolves.toEqual([
      "t.inside",
      "t.lateday"
    ]);
    await expect(tools("--until", "1h")).resolves.not.toContain("t.missing");
    await expect(tools("--until", "1h")).resolves.toEqual(
      ["t.after", "t.before", "t.inside", "t.lateday", "t.recent"].sort()
    );
    await expect(tools("--since", "7d", "--until", "1h")).resolves.toEqual(["t.recent"]);
  });

  it("report refuses --until before --since and a bad --until", async () => {
    const output = createOutput();
    const run = (...args: string[]) =>
      runCli(["report", "--audit", fixtureAuditPath, ...args], {
        stdout: output.stdout,
        stderr: output.stderr
      });

    expect(await run("--since", "2026-06-12T11:00:00Z", "--until", "2026-06-12T10:00:00Z")).toBe(1);
    expect(output.errors.join("\n")).toContain("--until must not be before --since");
    expect(await run("--until", "12/06/2026")).toBe(1);
    expect(output.errors.join("\n")).toContain("--until must be a valid ISO date");
  });

  it("report --format csv writes a header and one line for each event, with the filters", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    await writeAuditLog(auditPath, [
      auditEvent({
        tool: "a,b",
        agent: 'say "hi"',
        reason: "line\nbreak",
        matchedPolicyId: undefined
      }),
      auditEvent({ tool: "=1+1", agent: "other", decision: "block", status: "blocked" }),
      auditEvent({ tool: "@x", agent: "coding-agent", timestamp: undefined })
    ]);
    const run = async (...args: string[]): Promise<string> => {
      const output = createOutput();
      const exitCode = await runCli(["report", "--format", "csv", ...args], {
        cwd: dir,
        stdout: output.stdout
      });
      expect(exitCode).toBe(0);
      return output.lines.join("\n");
    };

    const all = await run();
    expect(all.split("\r\n")[0]).toBe(
      "timestamp,agent,tool,decision,observedDecision,matchedPolicyId,status,reason"
    );
    expect(all).toContain(
      '2026-06-12T10:30:00.000Z,"say ""hi""","a,b",allow,,,decision_logged,"line\nbreak"'
    );
    expect(all).toContain(",other,'=1+1,block,,allow-filesystem-read,blocked,");
    expect(all).toContain(",coding-agent,'@x,");
    const blocked = await run("--decision", "block");
    expect(blocked.split("\r\n")).toHaveLength(2);
    expect(blocked).toContain(",other,'=1+1,block,");
    expect(await run("--agent", "other")).toBe(blocked);
    expect((await run("--since", "2026-06-12")).split("\r\n")).toHaveLength(3);
  });

  it("report outputs valid JSON with safe event fields", async () => {
    const output = createOutput();

    const exitCode = await runCli(["report", "--audit", fixtureAuditPath, "--format", "json"], {
      stdout: output.stdout
    });

    const parsed = JSON.parse(output.lines.join("\n")) as {
      summary: { total: number; block: number; skippedMalformedLines: number };
      events: Array<{ decision?: string; tool?: string; argsRedacted?: unknown }>;
    };

    expect(exitCode).toBe(0);
    expect(parsed.summary.total).toBe(4);
    expect(parsed.summary.block).toBe(1);
    expect(parsed.summary.skippedMalformedLines).toBe(0);
    expect(parsed.events[0]?.decision).toBe("block");
    expect(parsed.events[0]?.argsRedacted).toBeUndefined();
    expect(parsed.events[3]?.tool).toBe("github.create_issue");
  });

  it("report markdown includes a summary table", async () => {
    const output = createOutput();

    const exitCode = await runCli(["report", "--audit", fixtureAuditPath, "--format", "markdown"], {
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("| Metric | Count |");
    expect(output.lines.join("\n")).toContain("| Total events | 4 |");
  });

  it("report markdown includes an agent summary", async () => {
    const output = createOutput();

    const exitCode = await runCli(["report", "--audit", fixtureAuditPath, "--format", "markdown"], {
      stdout: output.stdout
    });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("## Top Agents");
    expect(output.lines.join("\n")).toContain("| Agent | Count |");
    expect(output.lines.join("\n")).toContain("| `coding-agent` | 2 |");
    expect(output.lines.join("\n")).toContain("| `support-agent` | 2 |");
  });

  it("report does not print sensitive args", async () => {
    const dir = await createTempDir();
    const auditPath = join(dir, ".enforra/audit.jsonl");
    const output = createOutput();
    await writeAuditLog(auditPath, [
      {
        timestamp: "2026-06-12T10:30:00.000Z",
        agent: "coding-agent",
        tool: "terminal.run",
        decision: "block",
        matchedPolicyId: "block-secret",
        status: "blocked",
        argsRedacted: {
          apiKey: "[REDACTED]",
          token: "sk_live_should_not_print"
        },
        reason: "token=sk_live_should_not_print"
      }
    ]);

    const exitCode = await runCli(["report"], { cwd: dir, stdout: output.stdout });
    const text = output.lines.join("\n");

    expect(exitCode).toBe(0);
    expect(text).not.toContain("sk_live_should_not_print");
    expect(text).toContain("token=[REDACTED]");
  });

  it("doctor runs without throwing", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ dependencies: { "@enforra/sdk-node": "0.1.0" } }),
      "utf8"
    );
    await writeFile(join(dir, ".gitignore"), ".enforra\n", "utf8");

    const exitCode = await runCli(["doctor"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("Enforra doctor");
    expect(output.lines.join("\n")).toContain("✓ Node.js >=20");
    expect(output.lines.join("\n")).toContain(
      "! @enforra/sdk-node is in package.json, but not in node_modules"
    );
  });

  it("doctor finds the SDK in a folder above, as Node.js does", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    const project = join(dir, "packages/agent");
    await mkdir(join(dir, "node_modules/@enforra/sdk-node"), { recursive: true });
    await writeFile(join(dir, "node_modules/@enforra/sdk-node/package.json"), "{}", "utf8");
    await mkdir(project, { recursive: true });

    await runCli(["doctor"], { cwd: project, stdout: output.stdout });

    expect(output.lines.join("\n")).toContain("✓ @enforra/sdk-node installed");
  });

  it("doctor goes on when package.json is broken, and says so", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await writeFile(join(dir, "package.json"), "{ not json", "utf8");

    const exitCode = await runCli(["doctor"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    expect(output.lines.join("\n")).toContain("! package.json is not a valid JSON object");
  });

  it("test command outputs JSON when --json is provided", async () => {
    const dir = await createTempDir();
    const output = createOutput();
    await runCli(["init"], { cwd: dir, stdout: createOutput().stdout });

    const exitCode = await runCli(["test", "--json"], { cwd: dir, stdout: output.stdout });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(output.lines.join("\n"));
    expect(parsed.total).toBe(4);
    expect(parsed.passed).toBe(4);
    expect(parsed.failed).toBe(0);
    expect(parsed.cases).toHaveLength(4);
    expect(parsed.cases[0].name).toBe("blocks production customer delete");
    expect(parsed.cases[0].expected).toBe("block");
    expect(parsed.cases[0].actual).toBe("block");
    expect(parsed.cases[0].passed).toBe(true);
  });
});

async function createTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "enforra-cli-"));
}

function createOutput(): {
  lines: string[];
  errors: string[];
  stdout: { log: (message: string) => void };
  stderr: { error: (message: string) => void };
} {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    stdout: {
      log: (message: string) => lines.push(message)
    },
    stderr: {
      error: (message: string) => errors.push(message)
    }
  };
}

async function writePolicyFiles(dir: string, policy: string, cases: string): Promise<void> {
  await mkdir(join(dir, "policies"), { recursive: true });
  await writeFile(join(dir, "policies/enforra.yaml"), policy, "utf8");
  await writeFile(join(dir, "policies/enforra.cases.yaml"), cases, "utf8");
}

async function reportOf(
  events: Record<string, unknown>[],
  ...options: string[]
): Promise<{
  text: string;
  markdown: string;
  json: { calls: Record<string, unknown>; summary: Record<string, unknown> };
}> {
  const auditPath = join(await createTempDir(), "audit.jsonl");
  await writeAuditLog(auditPath, events);
  const print = async (format: string): Promise<string> => {
    const output = createOutput();
    await runCli(["report", "--audit", auditPath, "--format", format, ...options], {
      stdout: output.stdout
    });
    return output.lines.join("\n");
  };

  return {
    text: await print("text"),
    markdown: await print("markdown"),
    json: JSON.parse(await print("json"))
  };
}

async function writeAuditLog(path: string, events: Record<string, unknown>[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
}

function auditEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    timestamp: "2026-06-12T10:30:00.000Z",
    agent: "coding-agent",
    tool: "filesystem.read",
    decision: "allow",
    matchedPolicyId: "allow-filesystem-read",
    status: "decision_logged",
    argsRedacted: { path: "README.md" },
    ...overrides
  };
}

function starterPolicy(): string {
  return `version: 1
defaults:
  decision: block
policies:
  - id: block-production-customer-delete
    priority: 10
    match:
      tool: db.deleteTable
    conditions:
      all:
        - field: args.table
          operator: eq
          value: customers
        - field: context.environment
          operator: eq
          value: production
    decision: block

  - id: approve-external-email
    priority: 20
    match:
      tool: email.send
    conditions:
      any:
        - field: args.recipient
          operator: not_contains
          value: "@example.com"
    decision: require_approval

  - id: log-github-issue
    priority: 30
    match:
      tool: github.create_issue
    decision: log_only
`;
}

function starterCases(): string {
  return `version: 1
cases:
  - name: blocks production customer delete
    input:
      agent: ops-agent
      tool: db.deleteTable
      args:
        table: customers
      context:
        environment: production
    expect:
      decision: block
      matchedPolicyId: block-production-customer-delete

  - name: requires approval for external email
    input:
      agent: ops-agent
      tool: email.send
      args:
        recipient: external@outside.com
    expect:
      decision: require_approval
      matchedPolicyId: approve-external-email

  - name: logs GitHub issue
    input:
      agent: ops-agent
      tool: github.create_issue
      args:
        title: Review production change
    expect:
      decision: log_only
      matchedPolicyId: log-github-issue

  - name: unknown tool defaults to block
    input:
      agent: ops-agent
      tool: unknown.tool
      args: {}
    expect:
      decision: block
`;
}
