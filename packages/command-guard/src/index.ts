import { NEUTRAL_EXECUTABLES } from "./defaults.js";
import { describePart, normalizeOptions } from "./normalize.js";
import { splitCommand, type CommandPart } from "./parts.js";
import type {
  CommandClassification,
  CommandRisk,
  CommandSignal,
  CommandGuardOptions,
  CommandDetector,
  CommandDetectorInput,
  NormalizedCommandGuardOptions
} from "./types.js";

import { packageManagerDetector } from "./detectors/package-manager.js";
import { shellDetector } from "./detectors/shell.js";
import { gitDetector } from "./detectors/git.js";
import { networkDetector } from "./detectors/network.js";
import { secretsDetector } from "./detectors/secrets.js";
import { infraDetector } from "./detectors/infra.js";
import { privilegeDetector } from "./detectors/privilege.js";
import { filesDetector } from "./detectors/files.js";
import {
  hasBareTextRun,
  namesDownload,
  RUNS_DOWNLOAD,
  windowsDetector
} from "./detectors/windows.js";

// Re-export all public types and defaults
export * from "./types.js";
export { DEFAULT_SENSITIVE_PATHS } from "./defaults.js";
export { DEFAULT_INFRA_COMMANDS } from "./defaults.js";

const BUILT_IN_DETECTORS: CommandDetector[] = [
  filesDetector,
  windowsDetector,
  secretsDetector,
  privilegeDetector,
  infraDetector,
  gitDetector,
  networkDetector,
  shellDetector,
  packageManagerDetector
];

/** What is known about a program. */
interface Finding {
  tool?: string;
  category?: string;
  risk: CommandRisk;
  signals: CommandSignal[];
  detectors: string[];
}

const RISK_ORDER: Record<CommandRisk, number> = { low: 1, medium: 2, high: 3 };

const UNKNOWN: Finding = {
  tool: "command.exec",
  category: "unknown",
  risk: "medium",
  signals: ["unknown_command"],
  detectors: ["unknown"]
};

/**
 * Classify a command represented as an argv array into rich, structured signals and facts.
 *
 * A command line can start several programs, as in `cd web && npm install zod` or `sh -c "npm install zod"`. Each of
 * them is looked at. The signals of all of them count, and the riskiest one names the tool.
 *
 * Does NOT execute the command.
 * Does NOT make network calls.
 * Result is deterministic for identical inputs and options.
 */
export function classifyCommand(
  argv: string[],
  options?: CommandGuardOptions
): CommandClassification {
  const opts = normalizeOptions(options);
  const parts = splitCommand(argv);
  const first = describePart(parts[0] ?? { argv, isPiped: false, inner: [] }, opts);
  const executable = first.argv[0] ?? "";
  const { subcommand } = first;
  const command = argv.join(" ");

  const findings = parts.flatMap((part) => examine(part, opts, parts.length > 1));
  if (parts.length > 1) {
    // Your own detectors also see the line as a whole.
    findings.push(
      ask(opts.extraDetectors, { executable, subcommand, command, argv, options: opts })
    );
  }

  const downloads =
    namesDownload(command) || findings.some(({ signals }) => signals.includes("network_download"));
  if (downloads && hasBareTextRun(parts)) {
    const { suggestedRisk: risk, ...runsDownload } = RUNS_DOWNLOAD;
    findings.push({ ...runsDownload, risk, detectors: ["windows"] });
  }

  const known = findings.filter(isKnown);
  const { tool, category, suggestedRisk, signals, matchedDetectors } = summarize(
    known.length > 0 ? known : [UNKNOWN]
  );

  // Derive/populate compatibility boolean fields
  const destructiveOperation = signals.includes("delete_operation") && suggestedRisk === "high";
  const touchesSensitivePath = signals.includes("sensitive_path_access");
  const readsSecrets = signals.includes("secret_read") || signals.includes("environment_read");
  const writesSecrets = false; // not set by default
  const packageInstall = signals.includes("package_install");
  const packageMutation = signals.includes("package_mutation");
  const networkDownload = signals.includes("network_download");
  const downloadAndExecute = signals.includes("download_and_execute");
  const dataExfiltration = signals.includes("external_transfer");
  const cloudOrInfraAccess = signals.includes("infra_tool");
  const cloudCredentialAccess =
    cloudOrInfraAccess &&
    /\b(?:credentials?|tokens?|secrets?|secretsmanager|iam|auth)\b/.test(command);
  const privilegeEscalation = signals.includes("privilege_change");
  const workspaceWrite = false; // not set by default
  const unknownCommand = signals.includes("unknown_command");

  return {
    executable,
    subcommand,
    command,
    argv,
    tool,
    category,
    suggestedRisk,
    risk: suggestedRisk, // backward compatibility
    signals,
    matchedDetectors,
    destructiveOperation,
    touchesSensitivePath,
    readsSecrets,
    writesSecrets,
    packageInstall,
    packageMutation,
    networkDownload,
    downloadAndExecute,
    dataExfiltration,
    cloudOrInfraAccess,
    cloudCredentialAccess,
    privilegeEscalation,
    workspaceWrite,
    unknownCommand
  };
}

/** One program together with what it starts itself, as in `sudo npm install`. */
function examine(
  part: CommandPart,
  options: NormalizedCommandGuardOptions,
  hasNeighbors: boolean
): Finding[] {
  const mappings = options.commandMappings.map(
    ({ executable, subcommands, ...result }): CommandDetector =>
      (input) =>
        [input.executable, input.argv[0]].includes(executable) &&
        (!subcommands || subcommands.includes(input.subcommand))
          ? { ...result, matchedDetectors: ["command_mappings"] }
          : null
  );
  const input = describePart(part, options);
  const own = ask([...BUILT_IN_DETECTORS, ...options.extraDetectors, ...mappings], input);
  const inner = part.inner.flatMap((started) => examine(started, options, true));

  if (isKnown(own)) {
    // It keeps its own name: `sh -c "npm install"` is a call of the shell.
    const { suggestedRisk, signals, matchedDetectors } = summarize([
      own,
      ...inner.filter((finding) => finding !== UNKNOWN)
    ]);
    return [{ ...own, risk: suggestedRisk, signals, detectors: matchedDetectors }];
  }
  if (inner.length > 0 || (hasNeighbors && NEUTRAL_EXECUTABLES.includes(input.executable))) {
    return inner;
  }
  return [UNKNOWN];
}

/** The last detector that has a tool or a category wins, so that a mapping can override the built-in ones. */
function ask(detectors: CommandDetector[], input: CommandDetectorInput): Finding {
  const finding: Finding = { risk: "low", signals: [], detectors: [] };
  for (const detector of detectors) {
    const result = detector(input);
    finding.tool = result?.tool || finding.tool;
    finding.category = result?.category || finding.category;
    finding.risk = higherRisk(finding.risk, result?.suggestedRisk);
    finding.signals.push(...(result?.signals ?? []));
    finding.detectors.push(...(result?.matchedDetectors ?? []));
  }
  return finding;
}

function isKnown({ signals, detectors }: Finding): boolean {
  return signals.length > 0 || detectors.length > 0;
}

function summarize(
  findings: Finding[]
): Pick<
  CommandClassification,
  "tool" | "category" | "suggestedRisk" | "signals" | "matchedDetectors"
> {
  const suggestedRisk = findings.reduce<CommandRisk>(
    (risk, next) => higherRisk(risk, next.risk),
    "low"
  );
  const riskiest = findings
    .filter((finding) => finding.tool !== undefined)
    .reduce<
      Finding | undefined
    >((best, next) => (best === undefined || weight(next) > weight(best) ? next : best), undefined);
  const signals = [...new Set(findings.flatMap((finding) => finding.signals))];
  const runsDownload = signals.includes("download_and_execute");

  return {
    tool:
      runsDownload && signals.includes("network_download")
        ? "network.exec"
        : (riskiest?.tool ?? "command.exec"),
    category: runsDownload ? "download_and_execute" : (riskiest?.category ?? "unknown"),
    suggestedRisk,
    signals,
    matchedDetectors: [...new Set(findings.flatMap((finding) => finding.detectors))]
  };
}

/** Next to a program that runs something, one that only reads must not name the whole line. */
function weight({ risk, signals }: Finding): number {
  const onlyReads =
    signals.length > 0 &&
    signals.every((signal) => signal === "file_read" || signal === "source_control_read");
  return RISK_ORDER[risk] * 2 + (onlyReads ? 0 : 1);
}

function higherRisk(left: CommandRisk, right: CommandRisk = "low"): CommandRisk {
  return RISK_ORDER[right] > RISK_ORDER[left] ? right : left;
}

/**
 * Convenience wrapper returning only `{ tool, risk }` when the full classification is not needed.
 */
export function inferToolAndRisk(
  argv: string[],
  options?: CommandGuardOptions
): { tool: string; risk: CommandRisk } {
  const classification = classifyCommand(argv, options);
  return {
    tool: classification.tool,
    risk: classification.suggestedRisk
  };
}
