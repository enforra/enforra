import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  runPolicyTestsFromFiles,
  formatPolicyTestRun,
  formatPolicyTestRunJson
} from "@enforra/policy-simulator";
import { redactErrorMessage, verifyAuditLog } from "@enforra/local-audit";
import { loadPolicyFile } from "@enforra/policy-core";
import { runDriftBaseline, runDriftCheck } from "./drift.js";
import { runExplain } from "./explain.js";
import { formatEventsCsv } from "./csv.js";
import { lintPolicy } from "./lint.js";
import { JUnitReport } from "./junit.js";
import { describeError } from "./errors.js";
import { asCode, printable } from "./printable.js";
import { parseOptions, type ParsedOptions } from "./options.js";
import { formatReplay, replay, type ReplayEvent } from "./replay.js";
import { parseSince, parseUntil } from "./since.js";
import { runTestFolder } from "./test-folder.js";
import { suggest } from "./suggest.js";
import {
  countBy,
  oneEventPerCall,
  summarizeCalls,
  type AuditDecision,
  type CallEvent,
  type CallSummary
} from "./report-calls.js";

export interface CliIo {
  stdout?: Pick<typeof console, "log">;
  stderr?: Pick<typeof console, "error">;
  cwd?: string;
}

type ReportFormat = "text" | "json" | "markdown" | "csv";

interface SafeAuditEvent extends CallEvent {
  timestamp?: string;
  reason?: string;
}

interface AuditReportSummary {
  total: number;
  allow: number;
  block: number;
  require_approval: number;
  log_only: number;
  skippedMalformedLines: number;
}

interface AuditReport {
  auditFile: string;
  calls: CallSummary;
  /** From here on, events are counted. A call that ran has two. */
  summary: AuditReportSummary;
  agents: Record<string, number>;
  tools: Record<string, number>;
  decisions: Record<AuditDecision, number>;
  events: SafeAuditEvent[];
}

interface ReportFilters {
  since?: Date;
  until?: Date;
  agent?: string;
  tool?: string;
  decision?: AuditDecision;
}

const defaultPolicyPath = "policies/enforra.yaml";
const defaultCasesPath = "policies/enforra.cases.yaml";
/** What verifyAuditLog says about a log that was written without a hash chain. */
const withoutHashChain = "audit log does not contain integrity metadata";
const defaultAuditPath = ".enforra/audit.jsonl";
const sdkPackage = "@enforra/sdk-node";

export async function runCli(args: string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? console;
  const stderr = io.stderr ?? console;
  const cwd = io.cwd ?? process.cwd();

  try {
    if (args.length === 0 || args[0] === "help" || args.includes("--help") || args.includes("-h")) {
      stdout.log(helpText());
      return 0;
    }

    if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
      stdout.log(await readCliVersion());
      return 0;
    }

    const [command = "", subcommand] = args;

    if (command === "init") {
      return await runInit(args.slice(1), cwd, stdout);
    }

    if (command === "test") {
      return await runTest(args.slice(1), cwd, stdout, stderr);
    }

    if (command === "explain") {
      return await runExplain(args.slice(1), cwd, defaultPolicyPath, stdout);
    }

    if (command === "report") {
      return await runReport(args.slice(1), cwd, stdout, stderr);
    }

    if (command === "replay") {
      return await runReplay(args.slice(1), cwd, stdout, stderr);
    }

    if (command === "audit" && subcommand === "verify") {
      return await runAuditVerify(args.slice(2), cwd, stdout, stderr);
    }

    if (command === "drift" && subcommand === "baseline") {
      return await runDriftBaseline(args.slice(2), { cwd, stdout, stderr });
    }

    if (command === "drift" && subcommand === "check") {
      return await runDriftCheck(args.slice(2), { cwd, stdout, stderr });
    }

    if (command === "lint") {
      const { values, flags } = parseOptions(args.slice(1), {
        commandName: "lint",
        values: ["--policy"],
        flags: ["--json"]
      });
      const path = values.get("--policy") ?? defaultPolicyPath;
      const findings = lintPolicy(await loadPolicyFile(resolveCliPath(cwd, path)));
      if (flags.has("--json")) {
        stdout.log(JSON.stringify({ file: path, findings }));
      } else {
        stdout.log(`${printable(path)}:`);
        for (const finding of findings) {
          const id = printable(finding.id);
          stdout.log(
            finding.kind === "duplicate"
              ? `  duplicate rule ID: ${id}`
              : `  ${id} never decides because ${printable(finding.by)} comes first and covers all its calls`
          );
        }
        if (!findings.length) stdout.log("  No issues found.");
      }
      return findings.length ? 1 : 0;
    }

    if (command === "doctor") {
      parseOptions(args.slice(1), { commandName: "doctor" });
      return await runDoctor(cwd, stdout);
    }

    stderr.error(unknownCommand(command, subcommand));
    stderr.error('Run "npx @enforra/cli --help" to see all commands.');
    return 1;
  } catch (error) {
    stderr.error(describeError(error));
    return 1;
  }
}

const subcommands = new Map([
  ["audit", ["verify"]],
  ["drift", ["baseline", "check"]]
]);

function unknownCommand(command: string, subcommand = ""): string {
  const children = subcommands.get(command);
  if (children && (!subcommand || subcommand.startsWith("-"))) {
    const commands = children.map((child) => `${command} ${child}`);
    return `Unknown command: ${command}. Available commands: ${commands.join(", ")}.`;
  }
  const prefix = children ? `${command} ` : "";
  const word = children ? subcommand : command;
  const choices = children ?? [
    "init",
    "test",
    "explain",
    "report",
    "replay",
    "doctor",
    "lint",
    "help",
    ...subcommands.keys()
  ];
  const match = suggest(word, choices);
  return `Unknown command: ${prefix}${word}.` + (match ? ` Did you mean ${prefix}${match}?` : "");
}

/** The version from the package.json of the CLI, found from `src` and from `dist` alike. */
async function readCliVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  return String(manifest.version);
}

function helpText(): string {
  return `Enforra CLI

Options:
  --version, -v    Print the version of the CLI

Commands:
  init             Create starter policy and test files
                     --force
  test             Run policy tests
                     --policy <file>, --cases <file>, --trace, --json
                     --junit <file> writes a JUnit XML report
                     --folder <dir> tests YAML files in that folder only (no subfolders)
                     May be combined with --junit only
  explain          Explain a policy decision without running the tool
                     --agent <name> --tool <name> [--policy <file>] [--args <json>] [--context <json>] [--json]
  report           Summarize local JSONL audit logs
                     --audit <file>, --format text|json|markdown|csv, --agent <name>, --tool <name>,
                     --decision allow|block|require_approval|log_only, --since <ISO date|30m|24h|7d>,
                     --until <ISO date|30m|24h|7d>
  replay           Decide the calls of an audit log again, with another policy
                     --policy <file>, --audit <file>
  audit verify     Verify hash-chain audit log integrity
                     --path <file>, --json
  drift baseline   Record approved tool baseline
                     --tools <file>, --out <file>
  drift check      Detect tool definition drift from baseline
                     --tools <file>, --baseline <file>, --policy <file>, --risk-profile <file>,
                     --lint-rules <file>, --fail-on none|low|medium|high, --format text|json|markdown
  lint             Find duplicate IDs and unreachable rules in a policy
                     --policy <file>, --json
  doctor           Check local setup`;
}

async function runInit(
  args: string[],
  cwd: string,
  stdout: Pick<typeof console, "log">
): Promise<number> {
  const options = parseOptions(args, {
    commandName: "init",
    flags: ["--force"]
  });
  const force = options.flags.has("--force");
  const policyPath = join(cwd, defaultPolicyPath);
  const casesPath = join(cwd, defaultCasesPath);

  if (!force) {
    const existingPaths = [];
    if (await pathExists(policyPath)) {
      existingPaths.push(defaultPolicyPath);
    }
    if (await pathExists(casesPath)) {
      existingPaths.push(defaultCasesPath);
    }
    if (existingPaths.length > 0) {
      throw new Error(`${existingPaths.join(", ")} already exists. Use --force to overwrite.`);
    }
  }

  await writeStarterFile(policyPath, starterPolicy);
  await writeStarterFile(casesPath, starterCases);

  stdout.log(`Created:
  ${defaultPolicyPath}
  ${defaultCasesPath}

Next:
  npx @enforra/cli test --policy ${defaultPolicyPath} --cases ${defaultCasesPath}`);

  return 0;
}

async function writeStarterFile(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}

async function runTest(
  args: string[],
  cwd: string,
  stdout: Pick<typeof console, "log">,
  stderr: Pick<typeof console, "error">
): Promise<number> {
  const options = parseOptions(args, {
    commandName: "test",
    flags: ["--trace", "--json"],
    values: ["--policy", "--cases", "--folder", "--junit"]
  });
  const junit = options.values.get("--junit");
  const report = junit === undefined ? undefined : new JUnitReport(resolveCliPath(cwd, junit));
  const folder = options.values.get("--folder");
  if (folder !== undefined) {
    if (!folder) throw new Error("--folder requires a directory");
    if (options.values.has("--policy") || options.values.has("--cases") || options.flags.size > 0) {
      throw new Error("--folder cannot be combined with --policy, --cases, --trace or --json.");
    }
    return runTestFolder(resolveCliPath(cwd, folder), stdout, report);
  }

  const policyPath = resolveCliPath(cwd, options.values.get("--policy") ?? defaultPolicyPath);
  const casesPath = resolveCliPath(cwd, options.values.get("--cases") ?? defaultCasesPath);
  const trace = options.flags.has("--trace");
  const json = options.flags.has("--json");
  const result = await runPolicyTestsFromFiles(policyPath, casesPath, { trace });

  if (json) {
    stdout.log(formatPolicyTestRunJson(result));
  } else {
    stdout.log(formatPolicyTestRun(result));
  }

  if (!result.passed) {
    for (const failedResult of result.results.filter((testResult) => !testResult.passed)) {
      for (const error of failedResult.errors) {
        stderr.error(`${failedResult.name}: ${error}`);
      }
    }
  }

  report?.addSuite("Enforra policy tests", result);
  await report?.write([policyPath, casesPath]);

  return result.passed ? 0 : 1;
}

async function runAuditVerify(
  args: string[],
  cwd: string,
  stdout: Pick<typeof console, "log">,
  stderr: Pick<typeof console, "error">
): Promise<number> {
  const options = parseOptions(args, {
    commandName: "audit verify",
    flags: ["--json"],
    values: ["--path"],
    suggestions: {
      "--audit": "Use --path for audit verification."
    }
  });
  const json = options.flags.has("--json");
  const auditPath = resolveCliPath(cwd, options.values.get("--path") ?? defaultAuditPath);

  if (!(await pathExists(auditPath))) {
    if (json) {
      stdout.log(JSON.stringify({ valid: false, eventsChecked: 0, reason: "Audit log not found" }));
      return 1;
    }
    stderr.error(`Audit log not found: ${auditPath}`);
    stderr.error("Run an Enforra-protected tool call first, then try again.");
    return 1;
  }

  const result = await verifyAuditLog(auditPath);
  if (json) {
    stdout.log(JSON.stringify(result));
    return result.valid ? 0 : 1;
  }

  if (result.valid) {
    stdout.log(`Audit verification: valid
Events checked: ${result.eventsChecked}`);
    return 0;
  }

  if (result.firstInvalidLine === 1 && result.reason === withoutHashChain) {
    stdout.log(`Audit verification: not possible
This log has no hash chain, so nobody can say whether it was changed. That is the default, and nothing is wrong with it.
For a log that can be checked, create the client with auditIntegrity: "hash_chain" and a new file:
https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md`);
    return 1;
  }

  stdout.log(`Audit verification: invalid
Events checked: ${result.eventsChecked}
First invalid line: ${result.firstInvalidLine ?? "unknown"}
Reason: ${result.reason ?? "unknown"}`);
  return 1;
}

async function runReport(
  args: string[],
  cwd: string,
  stdout: Pick<typeof console, "log">,
  stderr: Pick<typeof console, "error">
): Promise<number> {
  const options = parseOptions(args, {
    commandName: "report",
    values: ["--audit", "--format", "--since", "--until", "--agent", "--tool", "--decision"],
    suggestions: {
      "--path": "Use --audit for audit reports."
    }
  });
  const auditPathInput = options.values.get("--audit") ?? defaultAuditPath;
  const auditPath = resolveCliPath(cwd, auditPathInput);
  const format = parseReportFormat(options.values.get("--format") ?? "text");
  const filters = parseReportFilters(options);

  if (!(await pathExists(auditPath))) {
    stderr.error(`Audit log not found: ${auditPath}`);
    stderr.error("Run an Enforra-protected tool call first, then try again.");
    return 1;
  }

  const report = buildAuditReport(await readFile(auditPath, "utf8"), auditPathInput, filters);

  if (format === "json") {
    stdout.log(JSON.stringify(report, null, 2));
    return 0;
  }

  if (format === "csv") {
    stdout.log(formatEventsCsv(report.events));
    return 0;
  }

  if (format === "markdown") {
    stdout.log(formatAuditReportMarkdown(report));
    return 0;
  }

  stdout.log(formatAuditReportText(report));
  return 0;
}

async function runReplay(
  args: string[],
  cwd: string,
  stdout: Pick<typeof console, "log">,
  stderr: Pick<typeof console, "error">
): Promise<number> {
  const options = parseOptions(args, { commandName: "replay", values: ["--policy", "--audit"] });
  const policyInput = options.values.get("--policy");
  if (policyInput === undefined) {
    stderr.error("replay needs a policy to decide with: --policy <file>");
    return 1;
  }

  const policyPath = resolveCliPath(cwd, policyInput);
  const auditPath = resolveCliPath(cwd, options.values.get("--audit") ?? defaultAuditPath);
  for (const [name, path] of [
    ["Policy", policyPath],
    ["Audit log", auditPath]
  ] as const) {
    if (!(await pathExists(path))) {
      stderr.error(`${name} not found: ${path}`);
      return 1;
    }
  }

  const policy = await loadPolicyFile(policyPath);
  const events = (await readFile(auditPath, "utf8")).split(/\r?\n/).flatMap(toReplayEvents);
  stdout.log(formatReplay(replay(policy, events)));
  return 0;
}

/** Nothing for a line that is no event, or that lacks something a policy has to know. */
function toReplayEvents(line: string): ReplayEvent[] {
  const parsed = parseAuditLine(line);
  const args = parsed?.argsRedacted ?? parsed?.args_redacted;
  if (parsed === undefined || !isRecord(args)) {
    return [];
  }

  const event = toSafeAuditEvent(parsed);
  const { agent, tool, decision } = event;
  const context = parsed.contextRedacted ?? parsed.context_redacted;
  return agent === undefined || tool === undefined || decision === undefined
    ? []
    : [{ ...event, agent, tool, decision, args, context: isRecord(context) ? context : undefined }];
}

function parseReportFormat(format: string): ReportFormat {
  if (format === "text" || format === "json" || format === "markdown" || format === "csv") {
    return format;
  }

  throw new Error("--format must be one of: text, json, markdown, csv");
}

function parseReportFilters(options: ParsedOptions): ReportFilters {
  const now = new Date();
  const sinceInput = options.values.get("--since");
  const since = sinceInput === undefined ? undefined : parseSince(sinceInput, now);
  const untilInput = options.values.get("--until");
  const until = untilInput === undefined ? undefined : parseUntil(untilInput, now);
  if (since !== undefined && until !== undefined && until < since) {
    throw new Error("--until must not be before --since");
  }

  const decisionInput = options.values.get("--decision");
  const decision = decisionInput === undefined ? undefined : parseAuditDecision(decisionInput);

  return {
    since,
    until,
    agent: options.values.get("--agent"),
    tool: options.values.get("--tool"),
    decision
  };
}

function parseAuditDecision(decision: string): AuditDecision {
  if (
    decision === "allow" ||
    decision === "block" ||
    decision === "require_approval" ||
    decision === "log_only"
  ) {
    return decision;
  }

  throw new Error("--decision must be one of: allow, block, require_approval, log_only");
}

function buildAuditReport(
  contents: string,
  auditFile: string,
  filters: ReportFilters
): AuditReport {
  const events: SafeAuditEvent[] = [];
  let skippedMalformedLines = 0;

  for (const line of contents.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue;
    }

    const parsed = parseAuditLine(line);
    if (parsed === undefined) {
      skippedMalformedLines += 1;
      continue;
    }

    const event = toSafeAuditEvent(parsed);
    if (matchesReportFilters(event, filters)) {
      events.push(event);
    }
  }

  return {
    auditFile,
    calls: summarizeCalls(events),
    summary: summarizeAuditEvents(events, skippedMalformedLines),
    agents: countBy(events, (event) => event.agent),
    tools: countBy(events, (event) => event.tool),
    decisions: {
      allow: countDecision(events, "allow"),
      block: countDecision(events, "block"),
      require_approval: countDecision(events, "require_approval"),
      log_only: countDecision(events, "log_only")
    },
    events
  };
}

function parseAuditLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toSafeAuditEvent(event: Record<string, unknown>): SafeAuditEvent {
  const decision = getDecision(event, "decision");
  const observedDecision = getDecision(event, "observed_decision");
  const reason = getString(event, "reason");

  return removeUndefinedProperties({
    timestamp: getString(event, "timestamp"),
    agent: getString(event, "agent"),
    tool: getString(event, "tool") ?? getString(event, "tool_name"),
    decision,
    observedDecision: observedDecision === decision ? undefined : observedDecision,
    matchedPolicyId: getString(event, "matchedPolicyId") ?? getString(event, "matched_policy_id"),
    reason: reason === undefined ? undefined : redactErrorMessage(reason),
    status: getString(event, "status")
  });
}

function matchesReportFilters(event: SafeAuditEvent, filters: ReportFilters): boolean {
  if (filters.agent !== undefined && event.agent !== filters.agent) {
    return false;
  }

  if (filters.tool !== undefined && event.tool !== filters.tool) {
    return false;
  }

  if (
    filters.decision !== undefined &&
    event.decision !== filters.decision &&
    event.observedDecision !== filters.decision
  ) {
    return false;
  }

  if (filters.since !== undefined || filters.until !== undefined) {
    if (event.timestamp === undefined) {
      return false;
    }

    const eventDate = new Date(event.timestamp);
    if (
      Number.isNaN(eventDate.getTime()) ||
      (filters.since !== undefined && eventDate < filters.since) ||
      (filters.until !== undefined && eventDate > filters.until)
    ) {
      return false;
    }
  }

  return true;
}

function summarizeAuditEvents(
  events: SafeAuditEvent[],
  skippedMalformedLines: number
): AuditReportSummary {
  return {
    total: events.length,
    allow: countDecision(events, "allow"),
    block: countDecision(events, "block"),
    require_approval: countDecision(events, "require_approval"),
    log_only: countDecision(events, "log_only"),
    skippedMalformedLines
  };
}

function countDecision(events: SafeAuditEvent[], decision: AuditDecision): number {
  return events.filter((event) => event.decision === decision).length;
}

function formatAuditReportText(report: AuditReport): string {
  const lines = [
    "Enforra audit report",
    "",
    "Audit file:",
    report.auditFile,
    "",
    "Summary:",
    ...summaryRows(report).map(([label, count]) => `${label}: ${count}`)
  ];

  lines.push("", "Top agents:", ...formatCountLines(report.calls.agents));
  lines.push("", "Top tools:", ...formatCountLines(report.calls.tools));
  lines.push("", "Top rules:", ...formatRuleLines(report.calls));
  lines.push("", "Blocked actions:", ...formatActionLines(blockedEvents(report)));
  lines.push("", "Approval required:", ...formatActionLines(approvalRequiredEvents(report)));

  const observed = observedEvents(report);
  if (observed.length > 0) {
    lines.push("", "Ran only because of observe mode:", ...formatActionLines(observed));
  }

  return lines.map(printable).join("\n");
}

/** What a person reads counts calls. Only the first and the last line are about the log itself. */
function summaryRows({ calls, summary }: AuditReport): [string, number][] {
  const rows: [string, number][] = [
    ["Total events", summary.total],
    ["Total calls", calls.total],
    ["Allowed", calls.allow],
    ["Blocked", calls.block],
    ["Required approval", calls.require_approval],
    ["Logged only", calls.log_only]
  ];
  const onlyWhenThereAreAny: [string, number][] = [
    ["Ended with an error", calls.failed],
    ["Would have been blocked", calls.wouldHaveBlocked],
    ["Would have needed approval", calls.wouldHaveRequiredApproval],
    ["Skipped malformed lines", summary.skippedMalformedLines]
  ];

  return [...rows, ...onlyWhenThereAreAny.filter(([, count]) => count > 0)];
}

function formatAuditReportMarkdown(report: AuditReport): string {
  const lines = [
    "# Enforra Audit Report",
    "",
    `Audit file: ${asCode(report.auditFile)}`,
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    ...summaryRows(report).map(([label, count]) => `| ${label} | ${count} |`),
    "",
    "## Top Agents",
    "",
    ...formatMarkdownCountLines(report.calls.agents, "Agent"),
    "",
    "## Top Tools",
    "",
    ...formatMarkdownCountLines(report.calls.tools, "Tool"),
    "",
    "## Top Rules",
    "",
    ...formatMarkdownRuleLines(report.calls),
    "",
    "## Blocked Actions",
    "",
    ...formatMarkdownActionLines(blockedEvents(report)),
    "",
    "## Approval Required Actions",
    "",
    ...formatMarkdownActionLines(approvalRequiredEvents(report))
  ];

  const observed = observedEvents(report);
  if (observed.length > 0) {
    lines.push(
      "",
      "## Ran Only Because Of Observe Mode",
      "",
      ...formatMarkdownActionLines(observed)
    );
  }

  return lines.join("\n");
}

function formatCountLines(counts: Record<string, number>): string[] {
  const entries = Object.entries(counts);
  if (entries.length === 0) {
    return ["(none)"];
  }

  return entries.map(([name, count]) => `${name}: ${count}`);
}

const withoutRuleLabel = "no rule, the default decided";

function formatRuleLines({ rules, withoutRule }: CallSummary): string[] {
  const last = withoutRule > 0 ? [`${withoutRuleLabel}: ${withoutRule}`] : [];
  return Object.keys(rules).length === 0 && withoutRule > 0
    ? last
    : [...formatCountLines(rules), ...last];
}

/** The names of rules are written as code, so this line cannot be one of them. */
function formatMarkdownRuleLines({ rules, withoutRule }: CallSummary): string[] {
  if (Object.keys(rules).length === 0 && withoutRule === 0) {
    return ["(none)"];
  }

  return [
    "| Rule | Count |",
    "| --- | ---: |",
    ...formatMarkdownCountRows(rules),
    ...(withoutRule > 0 ? [`| ${withoutRuleLabel} | ${withoutRule} |`] : [])
  ];
}

function formatMarkdownCountLines(counts: Record<string, number>, label: string): string[] {
  if (Object.keys(counts).length === 0) {
    return ["(none)"];
  }

  return [`| ${label} | Count |`, "| --- | ---: |", ...formatMarkdownCountRows(counts)];
}

function formatMarkdownCountRows(counts: Record<string, number>): string[] {
  return Object.entries(counts).map(
    ([name, count]) => `| ${asCode(name).replaceAll("|", "\\|")} | ${count} |`
  );
}

function formatActionLines(events: SafeAuditEvent[]): string[] {
  if (events.length === 0) {
    return ["(none)"];
  }

  return events.flatMap((event) => {
    const lines = [`* ${formatEventHeader(event)}`];
    if (event.reason !== undefined) {
      lines.push(`  reason: ${event.reason}`);
    }
    if (event.matchedPolicyId !== undefined) {
      lines.push(`  matched policy: ${event.matchedPolicyId}`);
    }
    return lines;
  });
}

function formatMarkdownActionLines(events: SafeAuditEvent[]): string[] {
  if (events.length === 0) {
    return ["(none)"];
  }

  return events.flatMap((event) => {
    const lines = [`- ${asCode(formatEventHeader(event))}`];
    if (event.reason !== undefined) {
      lines.push(`  - reason: ${asCode(event.reason)}`);
    }
    if (event.matchedPolicyId !== undefined) {
      lines.push(`  - matched policy: ${asCode(event.matchedPolicyId)}`);
    }
    return lines;
  });
}

function formatEventHeader(event: SafeAuditEvent): string {
  return [event.timestamp, event.agent, event.tool]
    .filter((value) => value !== undefined)
    .join(" ");
}

function blockedEvents(report: AuditReport): SafeAuditEvent[] {
  return report.events.filter((event) => event.decision === "block");
}

function approvalRequiredEvents(report: AuditReport): SafeAuditEvent[] {
  return report.events.filter((event) => event.decision === "require_approval");
}

function observedEvents(report: AuditReport): SafeAuditEvent[] {
  return oneEventPerCall(report.events).filter((event) => event.observedDecision !== undefined);
}

function resolveCliPath(cwd: string, inputPath: string): string {
  return isAbsolute(inputPath) ? inputPath : resolve(cwd, inputPath);
}

async function runDoctor(cwd: string, stdout: Pick<typeof console, "log">): Promise<number> {
  const lines = ["Enforra doctor", ""];
  lines.push(nodeMajorVersion() >= 20 ? "✓ Node.js >=20" : "! Node.js <20");

  try {
    await access(cwd, constants.W_OK);
    lines.push("✓ current directory writable");
  } catch {
    lines.push("! current directory is not writable");
  }

  const policiesPath = join(cwd, "policies");
  if (await directoryExists(policiesPath)) {
    lines.push("✓ policies directory found");
  } else {
    try {
      await access(cwd, constants.W_OK);
      lines.push("✓ policies directory can be created");
    } catch {
      lines.push("! policies directory missing and cannot be created");
    }
  }

  const gitignorePath = join(cwd, ".gitignore");
  const gitignore = await readOptionalFile(gitignorePath);
  if (
    gitignore
      ?.split(/\r?\n/)
      .some((line) => line.trim() === ".enforra" || line.trim() === ".enforra/")
  ) {
    lines.push("✓ .enforra found in .gitignore");
  } else {
    lines.push("! .enforra not found in .gitignore");
  }

  const packageJson = await readPackageJson(cwd);
  lines.push(await packageManagerLine(cwd, packageJson));
  lines.push(await sdkInstalledLine(cwd, packageJson));

  stdout.log(lines.join("\n"));
  return 0;
}

async function packageManagerLine(
  cwd: string,
  packageJson: Record<string, unknown> | undefined
): Promise<string> {
  if (await pathExists(join(cwd, "pnpm-lock.yaml"))) {
    return "✓ package manager detected: pnpm";
  }
  if (await pathExists(join(cwd, "yarn.lock"))) {
    return "✓ package manager detected: yarn";
  }
  if (await pathExists(join(cwd, "package-lock.json"))) {
    return "✓ package manager detected: npm";
  }

  if (typeof packageJson?.packageManager === "string") {
    return `✓ package manager detected: ${packageJson.packageManager}`;
  }

  return "! package manager not detected";
}

async function sdkInstalledLine(
  cwd: string,
  packageJson: Record<string, unknown> | undefined
): Promise<string> {
  if (await isInstalled(cwd, sdkPackage)) {
    return `✓ ${sdkPackage} installed`;
  }
  if (packageJson === undefined) {
    return (await pathExists(join(cwd, "package.json")))
      ? "! package.json is not a valid JSON object"
      : `! package.json not found; install ${sdkPackage} when adding enforcement`;
  }

  const listed = [packageJson.dependencies, packageJson.devDependencies].some(
    (dependencies) => isRecord(dependencies) && dependencies[sdkPackage] !== undefined
  );
  return listed
    ? `! ${sdkPackage} is in package.json, but not in node_modules`
    : `! ${sdkPackage} not found in package.json`;
}

/** Looks where Node.js looks: in node_modules of this folder and of every folder above it. */
async function isInstalled(cwd: string, packageName: string): Promise<boolean> {
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    if (await pathExists(join(folder, "node_modules", packageName, "package.json"))) {
      return true;
    }
    if (folder === dirname(folder)) {
      return false;
    }
  }
}

async function readPackageJson(cwd: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    const pathStat = await stat(path);
    return pathStat.isDirectory();
  } catch {
    return false;
  }
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function getString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function getDecision(record: Record<string, unknown>, key: string): AuditDecision | undefined {
  const value = record[key];
  return typeof value === "string" ? parseOptionalAuditDecision(value) : undefined;
}

function parseOptionalAuditDecision(decision: string): AuditDecision | undefined {
  if (
    decision === "allow" ||
    decision === "block" ||
    decision === "require_approval" ||
    decision === "log_only"
  ) {
    return decision;
  }

  return undefined;
}

function removeUndefinedProperties(event: SafeAuditEvent): SafeAuditEvent {
  return Object.fromEntries(
    Object.entries(event).filter(([, value]) => value !== undefined)
  ) as SafeAuditEvent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nodeMajorVersion(): number {
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  return Number.isNaN(major) ? 0 : major;
}

const starterPolicy = `version: 1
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

const starterCases = `version: 1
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
