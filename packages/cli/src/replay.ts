import { REDACTED_VALUE } from "@enforra/local-audit";
import {
  evaluatePolicyWithTrace,
  type PolicyFile,
  type PolicyRuleTrace,
  type ToolCallInput
} from "@enforra/policy-core";
import { printable } from "./printable.js";
import { oneEventPerCall, type AuditDecision, type CallEvent } from "./report-calls.js";

/** An event with everything that a policy needs to decide about the call again. */
export type ReplayEvent = CallEvent & ToolCallInput & { decision: AuditDecision };

export interface ReplayDifference {
  count: number;
  tool: string;
  before: AuditDecision;
  after: AuditDecision;
  /** Missing when no rule fits, and the default of the policy decides. */
  policyId?: string;
}

export interface Replay {
  calls: number;
  same: number;
  /** A rule looked at a value that the log hides. */
  notCertain: number;
  /** The most frequent difference comes first. */
  different: ReplayDifference[];
}

/** Decides all calls of a log again. In observe mode, what counts is what the policy itself says, before and now. */
export function replay(policy: PolicyFile, events: readonly ReplayEvent[]): Replay {
  const calls = oneEventPerCall(events);
  const different = new Map<string, ReplayDifference>();
  let same = 0;
  let notCertain = 0;

  for (const call of calls) {
    const result = evaluatePolicyWithTrace(policy, call);
    const before = call.observedDecision ?? call.decision;
    const after = result.observedDecision ?? result.decision;

    if (result.trace.policies.some((rule) => isOpen(rule, call))) {
      notCertain += 1;
    } else if (before === after) {
      same += 1;
    } else {
      const { tool } = call;
      const policyId = result.matchedPolicyId;
      const key = JSON.stringify([tool, before, after, policyId]);
      const count = (different.get(key)?.count ?? 0) + 1;
      different.set(key, { count, tool, before, after, policyId });
    }
  }

  return {
    calls: calls.length,
    same,
    notCertain,
    different: [...different.values()].sort((left, right) => right.count - left.count)
  };
}

/** Whether the rule fits depends on a hidden value. It does not when the other checks settle it already. */
function isOpen({ checks }: PolicyRuleTrace, call: ToolCallInput): boolean {
  const single = checks.filter(({ type }) => type !== "condition_group");
  const required = single.filter(({ group }) => group !== "any");
  const any = single.filter(({ group }) => group === "any");
  const isHidden = ({ type, field }: (typeof checks)[number]): boolean =>
    type === "condition" && hasHiddenValue(call, field);

  const cannotFit =
    required.some((check) => !check.passed && !isHidden(check)) ||
    (any.length > 0 && any.every((check) => !check.passed && !isHidden(check)));
  const mustFit =
    !required.some(isHidden) &&
    (any.length === 0 || any.some((check) => check.passed && !isHidden(check)));
  return !cannotFit && !mustFit;
}

/** For `args.login.user`, the log can hide the whole `login`. The trace then only says that there is no `user`. */
function hasHiddenValue(call: ToolCallInput, field: string): boolean {
  let value: unknown = call;
  for (const name of field.split(".")) {
    if (value === REDACTED_VALUE) return true;
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, name)) return false;
    value = (value as Record<string, unknown>)[name];
  }
  return JSON.stringify(value).includes(REDACTED_VALUE);
}

export function formatReplay({ calls, same, notCertain, different }: Replay): string {
  const lines = [`Calls in the log: ${calls}`, `Decided the same: ${same}`];
  if (notCertain > 0) {
    lines.push(`Not certain, because the log hides a value: ${notCertain}`);
  }
  if (different.length > 0) {
    const width = String(different[0]?.count).length;
    lines.push("", "Decided differently:");
    for (const { count, tool, before, after, policyId } of different) {
      const rule = policyId === undefined ? "(no rule fits)" : printable(policyId);
      lines.push(
        `  ${String(count).padStart(width)}  ${printable(tool)}  ${before} -> ${after}  ${rule}`
      );
    }
  }
  return lines.join("\n");
}
