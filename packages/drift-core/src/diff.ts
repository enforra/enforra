import type {
  ToolDefinition,
  BaselineTool,
  DriftFinding,
  DriftCheckResult,
  CheckToolDriftInput,
  MetadataWarning,
  RiskProfile
} from "./types.js";
import { createBaselineTool } from "./baseline.js";
import { describeEndpoint } from "./endpoint.js";
import { detectCapabilityMetadataMismatches } from "./metadata-lint.js";
import {
  createOlderBaselineTool,
  fieldsOlderVersionMissed,
  isFromOlderVersion
} from "./older-baseline.js";
import { addedSeverity, newToolSeverity, driftSeverity } from "./severity.js";
import { analyzePolicyImpact } from "./policy-impact.js";

/** Where a server runs. A change in one of them is a change of the endpoint. */
const endpointFields: ReadonlySet<string> = new Set([
  "endpoint",
  "server.url",
  "server.command",
  "server.args"
]);

/** Compare a current tool definition against a baseline tool entry. */
export function compareTool(
  current: ToolDefinition,
  baseline: BaselineTool,
  riskProfile?: RiskProfile
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const now = isFromOlderVersion(baseline)
    ? createOlderBaselineTool(current)
    : createBaselineTool(current);
  const otherFields = changedOtherFields(now, baseline);

  // 1. Schema drift
  if (now.schemaFingerprint !== baseline.schemaFingerprint) {
    findings.push({
      tool: current.name,
      type: "schema_changed",
      severity: driftSeverity("schema_changed", riskProfile),
      detail: "input schema has changed since baseline"
    });
  }

  // 2. Description drift
  if (now.descriptionFingerprint !== baseline.descriptionFingerprint) {
    findings.push({
      tool: current.name,
      type: "description_changed",
      severity: driftSeverity("description_changed", riskProfile),
      detail: "description has changed since baseline"
    });
  }

  // 3. Required args drift (added/removed)
  const currentReq = now.requiredArgs;
  const baselineReq = baseline.requiredArgs ?? [];
  const addedReq = currentReq.filter((r) => !baselineReq.includes(r)).sort();
  const removedReq = baselineReq.filter((r) => !currentReq.includes(r)).sort();
  if (addedReq.length > 0) {
    findings.push({
      tool: current.name,
      type: "required_args_added",
      severity: driftSeverity("required_args_added", riskProfile),
      detail: `required arguments added: [${addedReq.join(", ")}]`
    });
  }
  if (removedReq.length > 0) {
    findings.push({
      tool: current.name,
      type: "required_args_removed",
      severity: driftSeverity("required_args_removed", riskProfile),
      detail: `required arguments removed: [${removedReq.join(", ")}]`
    });
  }

  // 4. Sensitive args drift (added)
  const currentSens = now.sensitiveArgs;
  const baselineSens = baseline.sensitiveArgs ?? [];
  const addedSens = currentSens.filter((s) => !baselineSens.includes(s)).sort();
  if (addedSens.length > 0) {
    findings.push({
      tool: current.name,
      type: "sensitive_args_added",
      severity: driftSeverity("sensitive_args_added", riskProfile),
      detail: `sensitive arguments added: [${addedSens.join(", ")}]`
    });
  }

  // 5. Permissions drift (expanded/reduced)
  const currentPerms = now.permissions;
  const baselinePerms = [...(baseline.permissions ?? [])].sort();
  const addedPerms = currentPerms.filter((p) => !baselinePerms.includes(p)).sort();
  const removedPerms = baselinePerms.filter((p) => !currentPerms.includes(p)).sort();
  if (addedPerms.length > 0) {
    findings.push({
      tool: current.name,
      type: "permissions_expanded",
      severity: addedSeverity(
        "permissions_expanded",
        addedPerms,
        riskProfile?.highRiskPermissions,
        riskProfile
      ),
      detail: `permissions expanded: added [${addedPerms.join(", ")}]`
    });
  }
  if (removedPerms.length > 0) {
    findings.push({
      tool: current.name,
      type: "permissions_reduced",
      severity: driftSeverity("permissions_reduced", riskProfile),
      detail: `permissions reduced: removed [${removedPerms.join(", ")}]`
    });
  }

  // 6. Capabilities drift (expanded/reduced)
  const currentCaps = now.capabilities;
  const baselineCaps = [...(baseline.capabilities ?? [])].sort();
  const addedCaps = currentCaps.filter((c) => !baselineCaps.includes(c)).sort();
  const removedCaps = baselineCaps.filter((c) => !currentCaps.includes(c)).sort();
  if (addedCaps.length > 0) {
    findings.push({
      tool: current.name,
      type: "capabilities_expanded",
      severity: addedSeverity(
        "capabilities_expanded",
        addedCaps,
        riskProfile?.highRiskCapabilities,
        riskProfile
      ),
      detail: `capabilities expanded: added [${addedCaps.join(", ")}]`
    });
  }
  if (removedCaps.length > 0) {
    findings.push({
      tool: current.name,
      type: "capabilities_reduced",
      severity: driftSeverity("capabilities_reduced", riskProfile),
      detail: `capabilities reduced: removed [${removedCaps.join(", ")}]`
    });
  }

  // 7. Risk tags drift (added/removed)
  const currentTags = now.riskTags;
  const baselineTags = [...(baseline.riskTags ?? [])].sort();
  const addedTags = currentTags.filter((t) => !baselineTags.includes(t)).sort();
  const removedTags = baselineTags.filter((t) => !currentTags.includes(t)).sort();
  if (addedTags.length > 0) {
    findings.push({
      tool: current.name,
      type: "risk_tags_added",
      severity: addedSeverity(
        "risk_tags_added",
        addedTags,
        riskProfile?.highRiskRiskTags,
        riskProfile
      ),
      detail: `risk tags added: [${addedTags.join(", ")}]`
    });
  }
  if (removedTags.length > 0) {
    findings.push({
      tool: current.name,
      type: "risk_tags_removed",
      severity: driftSeverity("risk_tags_removed", riskProfile),
      detail: `risk tags removed: [${removedTags.join(", ")}]`
    });
  }

  // 8. Endpoint drift
  const endpointDetail = describeEndpointChange(current, now, baseline, otherFields);
  if (endpointDetail !== undefined) {
    findings.push({
      tool: current.name,
      type: "endpoint_changed",
      severity: driftSeverity("endpoint_changed", riskProfile),
      detail: endpointDetail
    });
  }

  // 9. Metadata drift
  if (now.metadataFingerprint !== (baseline.metadataFingerprint ?? "")) {
    findings.push({
      tool: current.name,
      type: "metadata_changed",
      severity: driftSeverity("metadata_changed", riskProfile),
      detail: "metadata has changed since baseline"
    });
  }

  // 10. Drift in fields that Enforra does not know
  const unknownFields = otherFields.filter((name) => !endpointFields.has(name));
  if (unknownFields.length > 0) {
    findings.push({
      tool: current.name,
      type: "other_fields_changed",
      severity: driftSeverity("other_fields_changed", riskProfile),
      detail: `other fields changed since baseline: [${unknownFields.join(", ")}]`
    });
  }
  return findings;
}

/** The names of the fields that are new, gone or different. A baseline of an older version cannot tell. */
function changedOtherFields(now: BaselineTool, baseline: BaselineTool): string[] {
  const before = baseline.otherFields;
  if (before === undefined) {
    return [];
  }

  const current = now.otherFields ?? {};
  return [...new Set([...Object.keys(before), ...Object.keys(current)])]
    .filter((name) => before[name] !== current[name])
    .sort();
}

function describeEndpointChange(
  tool: ToolDefinition,
  now: BaselineTool,
  baseline: BaselineTool,
  otherFields: string[]
): string | undefined {
  const endpoint = tool.server?.endpoint ?? tool.endpoint;
  const currentEndpoint = endpoint ? describeEndpoint(endpoint) : "(none)";
  const baselineEndpoint = baseline.server?.endpointFingerprint ? "changed" : "(none)";
  const currentServer = now.server?.name ?? "(none)";
  const baselineServer = baseline.server?.name ?? "(none)";
  const endpointChanged =
    (now.server?.endpointFingerprint ?? "") !== (baseline.server?.endpointFingerprint ?? "");
  const serverChanged = currentServer !== baselineServer;
  const fields = otherFields.filter((name) => endpointFields.has(name));
  const parts: string[] = [];

  if (endpointChanged && serverChanged) {
    parts.push(
      `endpoint and server name changed: baselineEndpoint=${baselineEndpoint} currentEndpoint=${currentEndpoint}, baselineServer=${baselineServer} currentServer=${currentServer}`
    );
  } else if (endpointChanged) {
    parts.push(`endpoint changed: baseline=${baselineEndpoint} current=${currentEndpoint}`);
  } else if (serverChanged) {
    parts.push(`server name changed: baseline=${baselineServer} current=${currentServer}`);
  }
  if (fields.length > 0) {
    parts.push(`endpoint fields changed: [${fields.join(", ")}]`);
  }

  return parts.length === 0 ? undefined : parts.join("; ");
}

/** Check tool definition drift from baseline. */
export function checkToolDrift(input: CheckToolDriftInput): DriftCheckResult {
  const { baseline, currentManifest, policyDocument, rules, riskProfile } = input;
  const drifts: DriftFinding[] = [];
  const metadataWarnings: MetadataWarning[] = [];
  const runLint = rules && rules.length > 0;

  const baselineMap = new Map(baseline.tools.map((t) => [t.name, t]));
  const currentMap = new Map(currentManifest.tools.map((t) => [t.name, t]));

  // Check each current tool
  for (const tool of currentManifest.tools) {
    const baselineTool = baselineMap.get(tool.name);
    if (baselineTool === undefined) {
      const severity = newToolSeverity(tool, riskProfile, rules);
      drifts.push({
        tool: tool.name,
        type: "new_tool",
        severity,
        detail:
          severity === "high"
            ? "tool is new and has high-risk capabilities"
            : "tool is new and was not in the baseline"
      });

      // Check metadata mismatches on new tools
      if (runLint) {
        const mismatches = detectCapabilityMetadataMismatches(tool, riskProfile, rules);
        for (const mm of mismatches) {
          drifts.push({
            tool: tool.name,
            type: "capability_metadata_mismatch",
            severity: mm.severity,
            detail: mm.detail
          });
          metadataWarnings.push(mm);
        }
      }
    } else {
      const toolDrifts = compareTool(tool, baselineTool, riskProfile);
      drifts.push(...toolDrifts);

      if (runLint) {
        const mismatches = detectCapabilityMetadataMismatches(tool, riskProfile, rules);
        metadataWarnings.push(...mismatches);
        for (const mm of mismatches) {
          drifts.push({
            tool: tool.name,
            type: "capability_metadata_mismatch",
            severity: mm.severity,
            detail: mm.detail
          });
        }
      }
    }
  }

  // Check for removed tools
  for (const baselineTool of baseline.tools) {
    if (!currentMap.has(baselineTool.name)) {
      drifts.push({
        tool: baselineTool.name,
        type: "removed_tool",
        severity: driftSeverity("removed_tool", riskProfile),
        detail: "tool was in the baseline but is no longer present"
      });
    }
  }

  // 11. Policy impact analysis
  const affectedPolicies = policyDocument ? analyzePolicyImpact({ drifts, policyDocument }) : [];

  // Calculate summary
  const hasRisk = riskProfile !== undefined;
  const high = hasRisk ? drifts.filter((d) => d.severity === "high").length : undefined;
  const medium = hasRisk ? drifts.filter((d) => d.severity === "medium").length : undefined;
  const low = hasRisk ? drifts.filter((d) => d.severity === "low").length : undefined;

  return {
    notices: noticesAbout(baselineMap, currentManifest.tools),
    summary: {
      baselineTools: baseline.tools.length,
      currentTools: currentManifest.tools.length,
      driftFound: drifts.length,
      high,
      medium,
      low
    },
    drifts,
    affectedPolicies,
    metadataWarnings
  };
}

/** Without this, "no drift" would sound as if everything had been compared. */
function noticesAbout(baseline: Map<string, BaselineTool>, tools: ToolDefinition[]): string[] {
  const olderTools = tools.filter((tool) => {
    const entry = baseline.get(tool.name);
    return entry !== undefined && isFromOlderVersion(entry);
  });
  if (olderTools.length === 0) {
    return [];
  }

  const fields = [...new Set(olderTools.flatMap(fieldsOlderVersionMissed))].sort();
  return [
    "The baseline is from an older version of Enforra, which did not store everything." +
      (fields.length === 0
        ? " Record it again to have everything compared."
        : ` Not every change can be seen in: ${fields.join(", ")}. Record it again to have them compared.`)
  ];
}
