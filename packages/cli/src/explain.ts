import { resolve } from "node:path";
import { redactPayload } from "@enforra/local-audit";
import {
  evaluatePolicyWithTrace,
  loadPolicyFile,
  type PolicyCheckTrace,
  type PolicyEvaluationResultWithTrace
} from "@enforra/policy-core";
import { parseOptions } from "./options.js";
import { printable } from "./printable.js";

function readObject(option: "--args" | "--context", value?: string): Record<string, unknown> {
  if (value === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Do not echo the input from the parser's error message.
  }
  const example = option === "--args" ? '{"amount":20}' : '{"environment":"production"}';
  throw new Error(`${option} requires a JSON object, for example ${option} '${example}'`);
}

function safeValue(field: string, value: unknown): unknown {
  if (value === undefined) return undefined;
  // Preserve the path so a sensitive parent such as args.credentials hides its children too.
  const keys = field.split(".");
  const nested = keys.reduceRight<unknown>((child, key) => ({ [key]: child }), value);
  let safe = redactPayload(nested);
  for (const key of keys) {
    if (typeof safe !== "object" || safe === null) break;
    safe = (safe as Record<string, unknown>)[key];
  }
  return safe;
}

// JSON.stringify would otherwise change overflowing numbers such as 1e400 to null.
function preserveNumber(_key: string, value: unknown): unknown {
  return typeof value === "number" && !Number.isFinite(value) ? String(value) : value;
}

function showValue(field: string, value: unknown): string {
  const safe = safeValue(field, value);
  if (safe === undefined) return "missing";
  if (typeof safe === "number") return String(safe);
  return printable(JSON.stringify(safe, preserveNumber));
}

function explainJson(result: PolicyEvaluationResultWithTrace): string {
  // Raw reasons can repeat unredacted values. Only include structured checks.
  const policies = result.trace.policies.map(({ policyId, priority, matched, checks }) => ({
    policyId,
    priority,
    matched,
    checks: checks.map(({ type, field, operator, group, passed, expectedValue, actualValue }) => ({
      type,
      field,
      operator,
      group,
      passed,
      expectedValue: safeValue(field, expectedValue),
      actualValue: safeValue(field, actualValue)
    }))
  }));
  return JSON.stringify(
    {
      decision: result.decision,
      matchedPolicyId: result.matchedPolicyId ?? null,
      observedDecision: result.enforcementMode === "observe" ? result.observedDecision : undefined,
      policies
    },
    preserveNumber
  );
}

function describeCheck(check: PolicyCheckTrace): string {
  const field = printable(check.field);
  if (check.type === "condition_group") {
    return `${field}: ${printable(String(check.actualValue))}`;
  }
  return `${field} ${check.operator} ${showValue(check.field, check.expectedValue)} (actual ${showValue(check.field, check.actualValue)})`;
}

export async function runExplain(
  args: string[],
  cwd: string,
  defaultPolicyPath: string,
  stdout: Pick<typeof console, "log">
): Promise<number> {
  const { values, flags } = parseOptions(args, {
    flags: ["--json"],
    commandName: "explain",
    values: ["--policy", "--agent", "--tool", "--args", "--context"]
  });
  const agent = values.get("--agent");
  const tool = values.get("--tool");
  if (!agent) throw new Error("explain requires --agent");
  if (!tool) throw new Error("explain requires --tool");
  const input = {
    agent,
    tool,
    args: readObject("--args", values.get("--args")),
    context: readObject("--context", values.get("--context"))
  };
  const policy = await loadPolicyFile(resolve(cwd, values.get("--policy") ?? defaultPolicyPath));
  const result = evaluatePolicyWithTrace(policy, input);
  if (flags.has("--json")) {
    stdout.log(explainJson(result));
    return 0;
  }
  const rule =
    result.matchedPolicyId === undefined
      ? "default (no matching rule)"
      : printable(result.matchedPolicyId);
  const lines = [`Decision: ${result.decision}`, `Rule: ${rule}`];
  if (result.enforcementMode === "observe") {
    lines.push(`Observe mode: decision under enforcement is ${result.observedDecision}`);
  }
  lines.push("", "Rules in evaluation order:");
  for (const entry of result.trace.policies) {
    lines.push(`  ${entry.matched ? "yes" : "no "}  ${printable(entry.policyId)}`);
    for (const check of entry.checks) {
      if (check.passed && (check.type === "agent" || check.type === "tool")) continue;
      lines.push(`       ${check.passed ? "pass" : "fail"}  ${describeCheck(check)}`);
    }
  }
  stdout.log(lines.join("\n"));
  return 0;
}
