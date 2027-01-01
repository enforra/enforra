import { performance } from "node:perf_hooks";
import {
  createLocalAuditLogger,
  redactErrorMessage,
  type AuditIntegrityMode,
  type LocalAuditLogger
} from "@enforra/local-audit";
import {
  evaluatePolicy,
  loadPolicyFile,
  type Decision,
  type PolicyFile,
  type ToolCallInput,
  type PolicyEvaluationResult
} from "@enforra/policy-core";

export interface CreateEnforraClientOptions {
  policyPath: string;
  auditPath?: string;
  auditIntegrity?: AuditIntegrityMode;
  /** The agent of every call that names none itself. */
  agent?: string;
}

export interface EnforceToolCallInput<TData> extends Omit<ToolCallInput, "agent"> {
  /** Can be left out when the client was created with an agent. */
  agent?: string;
  execute: () => Promise<TData>;
}

export type EnforceToolCallResult<TData> =
  | {
      ok: true;
      decision: "allow" | "log_only";
      matchedPolicyId?: string;
      reason: string;
      executed: true;
      data: TData;
    }
  | {
      ok: false;
      decision: "block";
      matchedPolicyId?: string;
      reason: string;
      executed: false;
      blocked: true;
      auditFailed?: true;
      error?: Error;
    }
  | {
      ok: false;
      decision: "require_approval";
      matchedPolicyId?: string;
      reason: string;
      executed: false;
      approvalRequired: true;
      auditFailed?: true;
      error?: Error;
    }
  | {
      ok: false;
      decision: "allow" | "log_only";
      matchedPolicyId?: string;
      reason: string;
      executed: true;
      auditFailed?: true;
      error: Error;
    }
  | {
      ok: false;
      decision: "allow" | "log_only";
      matchedPolicyId?: string;
      reason: string;
      executed: true;
      auditFailed: true;
      data: TData;
      error: Error;
    }
  | {
      ok: false;
      decision: "allow" | "log_only";
      matchedPolicyId?: string;
      reason: string;
      executed: false;
      auditFailed: true;
      error: Error;
    };

export interface EnforraClient {
  enforceToolCall<TData>(input: EnforceToolCallInput<TData>): Promise<EnforceToolCallResult<TData>>;
  agent?: string;
}

export async function createEnforraClient(
  options: CreateEnforraClientOptions
): Promise<EnforraClient> {
  const policyFile = await loadPolicyFile(options.policyPath);
  const auditLogger = createLocalAuditLogger(options.auditPath, {
    integrity: options.auditIntegrity
  });

  return createClient(policyFile, auditLogger, options.agent);
}

export function createClient(
  policyFile: PolicyFile,
  auditLogger: LocalAuditLogger,
  agent?: string
): EnforraClient {
  return {
    agent,
    async enforceToolCall<TData>(
      call: EnforceToolCallInput<TData>
    ): Promise<EnforceToolCallResult<TData>> {
      const { tool, args, context } = call;
      const input = { tool, args, context, agent: resolveAgent(policyFile, call.agent ?? agent) };
      const startedAt = performance.now();
      const evaluation = evaluatePolicy(policyFile, input);

      if (evaluation.decision === "block") {
        try {
          await auditLogger.append({
            ...auditFields(input, evaluation.decision, evaluation.matchedPolicyId, evaluation),
            status: "blocked",
            durationMs: durationSince(startedAt)
          });
        } catch (error) {
          return {
            ok: false,
            decision: "block",
            matchedPolicyId: evaluation.matchedPolicyId,
            reason: evaluation.reason,
            executed: false,
            blocked: true,
            auditFailed: true,
            error: normalizeError(error)
          };
        }

        return {
          ok: false,
          decision: "block",
          matchedPolicyId: evaluation.matchedPolicyId,
          reason: evaluation.reason,
          executed: false,
          blocked: true
        };
      }

      if (evaluation.decision === "require_approval") {
        try {
          await auditLogger.append({
            ...auditFields(input, evaluation.decision, evaluation.matchedPolicyId, evaluation),
            status: "pending_approval",
            durationMs: durationSince(startedAt)
          });
        } catch (error) {
          return {
            ok: false,
            decision: "require_approval",
            matchedPolicyId: evaluation.matchedPolicyId,
            reason: evaluation.reason,
            executed: false,
            approvalRequired: true,
            auditFailed: true,
            error: normalizeError(error)
          };
        }

        return {
          ok: false,
          decision: "require_approval",
          matchedPolicyId: evaluation.matchedPolicyId,
          reason: evaluation.reason,
          executed: false,
          approvalRequired: true
        };
      }

      try {
        await auditLogger.append({
          ...auditFields(input, evaluation.decision, evaluation.matchedPolicyId, evaluation),
          status: "decision_logged",
          durationMs: durationSince(startedAt)
        });
      } catch (error) {
        return {
          ok: false,
          decision: evaluation.decision,
          matchedPolicyId: evaluation.matchedPolicyId,
          // The error itself stays in `error`: its message can name a folder of the server.
          reason: `${evaluation.reason}, but the tool did not run, because the audit log could not be written`,
          executed: false,
          auditFailed: true,
          error: normalizeError(error)
        };
      }

      try {
        const data = await call.execute();

        try {
          await auditLogger.append({
            ...auditFields(input, evaluation.decision, evaluation.matchedPolicyId, evaluation),
            status: evaluation.decision === "log_only" ? "logged" : "executed",
            durationMs: durationSince(startedAt)
          });
        } catch (error) {
          return {
            ok: false,
            decision: evaluation.decision,
            matchedPolicyId: evaluation.matchedPolicyId,
            reason: evaluation.reason,
            executed: true,
            auditFailed: true,
            data,
            error: normalizeError(error)
          };
        }

        return {
          ok: true,
          decision: evaluation.decision,
          matchedPolicyId: evaluation.matchedPolicyId,
          reason: evaluation.reason,
          executed: true,
          data
        };
      } catch (error) {
        const normalizedError = normalizeError(error);
        try {
          await auditLogger.append({
            ...auditFields(input, evaluation.decision, evaluation.matchedPolicyId, evaluation),
            status: "failed",
            durationMs: durationSince(startedAt),
            error: redactErrorMessage(normalizedError.message)
          });
        } catch {
          return {
            ok: false,
            decision: evaluation.decision,
            matchedPolicyId: evaluation.matchedPolicyId,
            reason: evaluation.reason,
            executed: true,
            auditFailed: true,
            error: normalizedError
          };
        }

        return {
          ok: false,
          decision: evaluation.decision,
          matchedPolicyId: evaluation.matchedPolicyId,
          reason: evaluation.reason,
          executed: true,
          error: normalizedError
        };
      }
    }
  };
}

/** Without a name, a rule for one agent would be passed over, and nobody would notice. */
function resolveAgent(policyFile: PolicyFile, agent: string | undefined): string {
  if (agent) {
    return agent;
  }

  const rule = policyFile.policies.find(({ match }) => match.agent && match.agent !== "*");
  if (rule) {
    throw new Error(
      `policy ${rule.id} is for one agent, and this call names none: set agent in enforceToolCall or in createEnforraClient`
    );
  }
  return "unknown-agent";
}

function auditFields(
  input: ToolCallInput,
  decision: Decision,
  matchedPolicyId: string | undefined,
  evaluation?: PolicyEvaluationResult
) {
  return {
    agent: input.agent,
    tool: input.tool,
    decision,
    matchedPolicyId,
    args: input.args,
    context: input.context,
    enforcement_mode: evaluation?.enforcementMode,
    observed_decision: evaluation?.observedDecision,
    effective_decision: evaluation?.decision,
    shadow: evaluation?.enforcementMode === "observe" ? true : undefined,
    observe_mode: evaluation?.enforcementMode === "observe" ? true : undefined
  };
}

function durationSince(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
