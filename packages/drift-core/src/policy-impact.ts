import type {
  AffectedPolicy,
  AnalyzePolicyImpactInput,
  DriftFinding,
  PolicyDocumentRef,
  PolicyRuleRef
} from "./types.js";

/** Tells which rules still let a tool run that is no longer the one that was approved. */
export function analyzePolicyImpact(input: AnalyzePolicyImpactInput): AffectedPolicy[] {
  const { drifts, policyDocument } = input;
  const seen = new Set<string>();

  return drifts.flatMap((drift) => {
    const key = `${drift.tool}:${drift.type}`;
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return impactOf(drift, policyDocument);
  });
}

function impactOf(drift: DriftFinding, policyDocument: PolicyDocumentRef): AffectedPolicy[] {
  const { tool, type, severity } = drift;
  const { rules, defaultIsReached } = rulesFor(tool, policyDocument.policies);
  const affected = rules
    .filter((rule) => letsRun(rule.decision))
    .map((rule): AffectedPolicy => {
      const isDirect = rule.match.tool === tool;
      return {
        policyId: rule.id,
        tool,
        reason: isDirect
          ? `Policy rule lets tool '${tool}' run, which has drifted (${type})`
          : `Policy rule lets all tools run via wildcard or unconstrained match, which covers drifted tool '${tool}' (${type})`,
        severity,
        suggestedAction: isDirect
          ? "Verify the tool changes and recreate baseline, or change decision to require_approval."
          : "Restrict wildcard policy to specific approved tools or update baseline."
      };
    });

  if (defaultIsReached && letsRun(policyDocument.defaults?.decision)) {
    affected.push({
      policyId: "default",
      tool,
      reason: `Tool '${tool}' has drifted (${type}), and the default decision lets it run`,
      severity,
      suggestedAction: "Add an explicit policy rule to block or require approval for this tool."
    });
  }

  if (type === "new_tool" && severity === "high" && rules.length === 0 && affected.length === 0) {
    affected.push({
      policyId: "none",
      tool,
      reason: `New high-risk tool '${tool}' has no matching policy rules`,
      severity: "medium",
      suggestedAction: "Define an explicit policy rule for this tool."
    });
  }

  return affected;
}

/** The rules that can decide about a tool, in the order of @enforra/policy-core. After one that always matches, none can. */
function rulesFor(
  tool: string,
  policies: PolicyRuleRef[]
): { rules: PolicyRuleRef[]; defaultIsReached: boolean } {
  const ordered = [...policies]
    .sort((left, right) => (left.priority ?? Infinity) - (right.priority ?? Infinity) || 0)
    .filter(({ match }) => isAny(match.tool) || match.tool === tool);
  const last = ordered.findIndex(
    ({ match, conditions }) => isAny(match.agent) && conditions === undefined
  );

  return last === -1
    ? { rules: ordered, defaultIsReached: true }
    : { rules: ordered.slice(0, last + 1), defaultIsReached: false };
}

function isAny(name: string | undefined): boolean {
  return name === undefined || name === "*";
}

function letsRun(decision: string | undefined): boolean {
  return decision !== undefined && ["allow", "log_only"].includes(decision.toLowerCase());
}
