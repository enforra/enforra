import { resolve } from "node:path";
import { redactPayload } from "@enforra/local-audit";
import {
  evaluatePolicyWithTrace,
  loadPolicyFile,
  type PolicyCheckTrace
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

function showValue(field: string, value: unknown): string {
  if (value === undefined) return "missing";
  // Preserve the path so a sensitive parent such as args.credentials hides its children too.
  const keys = field.split(".");
  const nested = keys.reduceRight<unknown>((child, key) => ({ [key]: child }), value);
  let safe = redactPayload(nested);
  for (const key of keys) {
    if (typeof safe !== "object" || safe === null) break;
    safe = (safe as Record<string, unknown>)[key];
  }
  // JSON.stringify would show an overflowing JSON number such as 1e400 as null.
  if (typeof safe === "number" && !Number.isFinite(safe)) return String(safe);
  return printable(
    JSON.stringify(safe, (_key, item: unknown) =>
      typeof item === "number" && !Number.isFinite(item) ? String(item) : item
    )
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
  const { values } = parseOptions(args, {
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
