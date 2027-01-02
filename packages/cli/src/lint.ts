import type { Decision, PolicyCondition, PolicyFile, PolicyRule } from "@enforra/policy-core";

export type LintFinding =
  | { kind: "duplicate"; id: string }
  | { kind: "shadowed"; id: string; by: string };

export function lintPolicy(policy: PolicyFile): LintFinding[] {
  const findings: LintFinding[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of policy.policies) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  for (const id of duplicates) findings.push({ kind: "duplicate", id });

  // A stable sort preserves file order for ties, including rules without a priority.
  const ordered = [...policy.policies].sort(
    (a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity)
  );
  const earlier: PolicyRule[] = [];
  for (const rule of ordered) {
    const covering = earlier.find((candidate) => covers(candidate, rule));
    if (covering) findings.push({ kind: "shadowed", id: rule.id, by: covering.id });
    earlier.push(rule);
  }
  return findings;
}

function coversName(first?: string, later?: string): boolean {
  return first === undefined || first === "*" || first === later;
}

function covers(first: PolicyRule, later: PolicyRule): boolean {
  if (
    !coversName(first.match.agent, later.match.agent) ||
    !coversName(first.match.tool, later.match.tool)
  )
    return false;
  if (!first.conditions) return true;
  if (!later.conditions) return false;

  const required = Array.isArray(first.conditions) ? first.conditions : first.conditions.all;
  const given = Array.isArray(later.conditions) ? later.conditions : later.conditions.all;
  if (!required || !given || (!Array.isArray(first.conditions) && first.conditions.any))
    return false;

  const widerTypes = !stops(first.decision) && stops(later.decision);
  return required.every((a) => given.some((b) => coversCondition(a, b, widerTypes)));
}

function stops(decision: Decision): boolean {
  return decision === "block" || decision === "require_approval";
}

function coversCondition(a: PolicyCondition, b: PolicyCondition, widerTypes: boolean): boolean {
  if (a.field !== b.field) return false;
  if (a.operator === b.operator && a.value === b.value) {
    // Stopping rules also match mismatched types for neq and boolean/number switches for eq.
    if (widerTypes && a.operator === "neq") return false;
    if (
      widerTypes &&
      a.operator === "eq" &&
      (typeof a.value === "boolean" || a.value === 0 || a.value === 1)
    )
      return false;
    return true;
  }

  if (typeof a.value !== "number" || typeof b.value !== "number") return false;
  if (
    (a.operator === "gt" || a.operator === "gte") &&
    (b.operator === "gt" || b.operator === "gte")
  ) {
    return a.value < b.value || (a.value === b.value && a.operator === "gte");
  }
  if (
    (a.operator === "lt" || a.operator === "lte") &&
    (b.operator === "lt" || b.operator === "lte")
  ) {
    return a.value > b.value || (a.value === b.value && a.operator === "lte");
  }
  return false;
}
