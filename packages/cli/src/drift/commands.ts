import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  checkToolDrift,
  parseToolManifest,
  parseBaselineFile,
  createToolBaseline,
  validateRiskProfile,
  isSafeRegex
} from "@enforra/drift-core";
import type {
  ToolManifest,
  BaselineFile,
  PolicyDocumentRef,
  CapabilityRule,
  RiskProfile
} from "@enforra/drift-core";
import { loadPolicyFile } from "@enforra/policy-core";
import { describeError } from "../errors.js";
import { printable } from "../printable.js";
import { parseOptions } from "../options.js";
import { formatDriftMarkdown, formatDriftText } from "./format.js";
import type { CliDriftReport } from "./format.js";

const severityRank = {
  low: 1,
  medium: 2,
  high: 3
};

export type DriftReportFormat = "text" | "json" | "markdown";
export type DriftFailLevel = "none" | "low" | "medium" | "high";

export interface DriftCliIo {
  stdout?: Pick<typeof console, "log">;
  stderr?: Pick<typeof console, "error">;
  cwd?: string;
}

const failLevelRank: Record<DriftFailLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3
};

/** Returns true if the result should cause a non-zero exit code. */
export function shouldFail(result: CliDriftReport, failLevel: DriftFailLevel): boolean {
  if (failLevel === "none") {
    return false;
  }

  const threshold = failLevelRank[failLevel];
  return result.drifts.some((f) => f.severity && severityRank[f.severity] >= threshold);
}

const defaultBaselinePath = ".enforra/tool-baseline.json";

/** Command runner for 'drift baseline' */
export async function runDriftBaseline(args: string[], io: DriftCliIo = {}): Promise<number> {
  const stdout = io.stdout ?? console;
  const stderr = io.stderr ?? console;
  const cwd = io.cwd ?? process.cwd();

  try {
    const options = parseOptions(args, {
      commandName: "drift baseline",
      values: ["--tools", "--out"]
    });

    const toolsPath = options.values.get("--tools");
    if (toolsPath === undefined) {
      stderr.error("--tools is required");
      stderr.error(
        "Usage: npx @enforra/cli drift baseline --tools tools.json [--out baseline.json]"
      );
      return 1;
    }

    const outPath = resolvePath(cwd, options.values.get("--out") ?? defaultBaselinePath);
    const resolvedToolsPath = resolvePath(cwd, toolsPath);

    let contents: string;
    try {
      contents = await readFile(resolvedToolsPath, "utf8");
    } catch {
      stderr.error(`Tool manifest not found: ${resolvedToolsPath}`);
      return 1;
    }

    let manifest: ToolManifest;
    try {
      manifest = parseToolManifest(contents);
    } catch (error) {
      stderr.error(
        `Invalid tool manifest: ${printable(error instanceof Error ? error.message : String(error))}`
      );
      return 1;
    }

    const baseline = createToolBaseline(manifest);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(baseline, null, 2) + "\n", "utf8");

    stdout.log(`Baseline created: ${outPath}`);
    stdout.log(`Tools recorded: ${baseline.toolCount}`);
    if (!options.values.has("--out")) {
      stdout.log(
        "This folder is usually in .gitignore. For a check in CI, use --out with a folder that you commit."
      );
    }
    return 0;
  } catch (error) {
    stderr.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Command runner for 'drift check' */
export async function runDriftCheck(args: string[], io: DriftCliIo = {}): Promise<number> {
  const stdout = io.stdout ?? console;
  const stderr = io.stderr ?? console;
  const cwd = io.cwd ?? process.cwd();

  try {
    const options = parseOptions(args, {
      commandName: "drift check",
      values: [
        "--tools",
        "--baseline",
        "--format",
        "--fail-on",
        "--policy",
        "--lint-rules",
        "--risk-profile"
      ]
    });

    const toolsPathInput = options.values.get("--tools");
    if (toolsPathInput === undefined) {
      stderr.error("--tools is required");
      stderr.error(
        "Usage: npx @enforra/cli drift check --tools tools.json [--baseline baseline.json] [--format text|json|markdown] [--fail-on none|low|medium|high] [--policy policy.yaml] [--lint-rules rules.json] [--risk-profile profile.json]"
      );
      return 1;
    }

    const baselinePathInput = options.values.get("--baseline") ?? defaultBaselinePath;
    const toolsPath = resolvePath(cwd, toolsPathInput);
    const baselinePath = resolvePath(cwd, baselinePathInput);
    const format = parseDriftReportFormat(options.values.get("--format") ?? "text");
    const failOn = parseDriftFailLevel(options.values.get("--fail-on") ?? "medium");

    let toolsContents: string;
    try {
      toolsContents = await readFile(toolsPath, "utf8");
    } catch {
      stderr.error(`Tool manifest not found: ${toolsPath}`);
      return 1;
    }

    let baselineContents: string;
    try {
      baselineContents = await readFile(baselinePath, "utf8");
    } catch {
      stderr.error(`Baseline file not found: ${baselinePath}`);
      stderr.error("Run 'npx @enforra/cli drift baseline' first to create a baseline.");
      return 1;
    }

    let manifest: ToolManifest;
    try {
      manifest = parseToolManifest(toolsContents);
    } catch (error) {
      stderr.error(
        `Invalid tool manifest: ${printable(error instanceof Error ? error.message : String(error))}`
      );
      return 1;
    }

    let baseline: BaselineFile;
    try {
      baseline = parseBaselineFile(baselineContents);
    } catch (error) {
      stderr.error(
        `Invalid baseline file: ${error instanceof Error ? error.message : String(error)}`
      );
      return 1;
    }

    const policyPathInput = options.values.get("--policy");
    let policyDocument: PolicyDocumentRef | undefined = undefined;
    if (policyPathInput !== undefined) {
      const policyPath = resolvePath(cwd, policyPathInput);
      try {
        policyDocument = (await loadPolicyFile(policyPath)) as unknown as PolicyDocumentRef;
      } catch (error) {
        stderr.error(`Failed to load policy file: ${describeError(error)}`);
        return 1;
      }
    }

    const rulesPathInput = options.values.get("--lint-rules");
    let rules: CapabilityRule[] | undefined = undefined;
    if (rulesPathInput !== undefined) {
      const resolvedRulesPath = resolvePath(cwd, rulesPathInput);
      try {
        const rawRules = JSON.parse(await readFile(resolvedRulesPath, "utf8"));
        if (!Array.isArray(rawRules)) {
          throw new Error("Rules file must contain a JSON array of rule objects");
        }
        rules = rawRules.map((r: unknown) => {
          if (typeof r !== "object" || r === null) {
            throw new Error("Invalid rule format: rule must be a JSON object");
          }
          const rule = r as Record<string, unknown>;
          if (typeof rule.pattern !== "string" || typeof rule.capability !== "string") {
            throw new Error("Invalid rule format: pattern and capability must be strings");
          }
          if (!isSafeRegex(rule.pattern)) {
            throw new Error(
              `Invalid rule pattern: Regex pattern '${rule.pattern}' is potentially unsafe (catastrophic backtracking risk)`
            );
          }
          return {
            pattern: new RegExp(rule.pattern, "i"),
            capability: rule.capability
          };
        });
      } catch (error) {
        stderr.error(
          `Failed to load/parse --lint-rules file: ${error instanceof Error ? error.message : String(error)}`
        );
        return 1;
      }
    }
    const riskProfilePathInput = options.values.get("--risk-profile");
    let riskProfile: RiskProfile | undefined = undefined;
    if (riskProfilePathInput !== undefined) {
      const resolvedRiskProfilePath = resolvePath(cwd, riskProfilePathInput);
      try {
        const parsedProfile = JSON.parse(await readFile(resolvedRiskProfilePath, "utf8"));
        riskProfile = validateRiskProfile(parsedProfile);
      } catch (error) {
        stderr.error(
          `Failed to load/parse --risk-profile file: ${error instanceof Error ? error.message : String(error)}`
        );
        return 1;
      }
    }

    const coreResult = checkToolDrift({
      baseline,
      currentManifest: manifest,
      policyDocument,
      rules,
      riskProfile
    });

    const result: CliDriftReport = {
      ...coreResult,
      baselineFile: baselinePathInput,
      toolsFile: toolsPathInput,
      checkedAt: new Date().toISOString()
    };

    if (format === "json") {
      stdout.log(JSON.stringify(result, null, 2));
    } else if (format === "markdown") {
      stdout.log(formatDriftMarkdown(result));
    } else {
      stdout.log(formatDriftText(result));
    }

    for (const notice of result.notices) {
      stderr.error(`Note: ${printable(notice)}`);
    }
    if (riskProfile === undefined && failOn !== "none" && result.drifts.length > 0) {
      stderr.error(
        "Note: without --risk-profile, findings have no severity, and --fail-on never fails."
      );
    }

    return shouldFail(result, failOn) ? 1 : 0;
  } catch (error) {
    stderr.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function parseDriftReportFormat(format: string): DriftReportFormat {
  if (format === "text" || format === "json" || format === "markdown") {
    return format;
  }
  throw new Error("--format must be one of: text, json, markdown");
}

function parseDriftFailLevel(level: string): DriftFailLevel {
  if (level === "none" || level === "low" || level === "medium" || level === "high") {
    return level;
  }
  throw new Error("--fail-on must be one of: none, low, medium, high");
}

function resolvePath(cwd: string, inputPath: string): string {
  return isAbsolute(inputPath) ? inputPath : resolve(cwd, inputPath);
}
