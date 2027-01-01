/** The steps around a tool call: ask, wait for a person, claim, run, report. Part of the Enforra SDK. */
import type {
  EnforraConfig,
  ToolCallResult,
  ApprovalWaitOptions,
  ApprovalWaitResult,
  ToolCallStatus,
  ParameterConstraint,
  ParameterConstraintChange,
  ParameterConstraintViolation
} from "./sdk-types.js";

export class Enforra {
  private apiKey: string;
  private agentKey: string;
  private baseUrl: string;
  private timeoutMs: number;
  private cloudApprovalBindings = new Map<string, string>();

  constructor(config: EnforraConfig) {
    this.apiKey = config.apiKey;
    this.agentKey = config.agentKey;
    this.baseUrl = config.baseUrl.replace(/\/$/, ""); // Remove trailing slash
    this.timeoutMs = config.timeoutMs || 10000;
  }

  /** Every request goes through here. The plugins look at what is sent before it goes out. */
  protected async fetchAPI<T>(path: string, options: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...options,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "X-Enforra-Constraint-Version": "1",
          ...options.headers
        },
        // Another address would get the arguments, and its answer would count.
        redirect: "error",
        signal: controller.signal
      });

      if (!response.ok) {
        // We do not retry 4xx errors
        const errorBody = await response.text().catch(() => "");
        throw new Error(`Enforra API error: ${response.status} - ${errorBody}`);
      }

      return (await response.json()) as T;
    } catch (err: any) {
      if (err.name === "AbortError") {
        throw new Error("Enforra API timeout");
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Evaluates a tool call, and executes the callback if allowed or logged.
   * If Enforra is unreachable, it fails closed (blocks).
   */
  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    callback: (effectiveArgs?: Record<string, unknown>) => Promise<unknown>,
    context?: Record<string, unknown>
  ): Promise<ToolCallResult> {
    let evaluation: any;

    try {
      evaluation = await this.fetchAPI<any>("/v1/tool-calls", {
        method: "POST",
        body: JSON.stringify({
          agent_key: this.agentKey,
          tool_name: toolName,
          args,
          context: context || {}
        })
      });
    } catch (err: any) {
      console.warn(
        `[Enforra SDK] Failed to evaluate tool call, defaulting to blocked. Error: ${err.message}`
      );
      return {
        toolCallId: "unknown",
        decision: "block",
        status: "blocked",
        shouldExecute: false,
        reason: "Enforra API unreachable or returned an error"
      };
    }

    const toolCallId = evaluation.tool_call_id || evaluation.toolCallId;
    const approvalId = evaluation.approval_id || evaluation.approvalId;
    // Only a clear yes counts. "false" as a text would be true for JavaScript.
    const shouldExecute = (evaluation.should_execute ?? evaluation.shouldExecute) === true;
    const effectiveArgs = evaluation.effective_args || evaluation.effectiveArgs || args;
    const constraintVersion = evaluation.constraint_version || evaluation.constraintVersion;
    const constraintChanges = evaluation.constraint_changes || evaluation.constraintChanges || [];

    if (shouldExecute) {
      try {
        const result = await callback(effectiveArgs);
        await this.reportResult(toolCallId, "executed", result);

        return {
          ...evaluation,
          toolCallId,
          approvalId,
          shouldExecute,
          effectiveArgs,
          constraintVersion,
          constraintChanges,
          result
        };
      } catch (err: any) {
        await this.reportResult(toolCallId, "failed", undefined, err.message);

        return {
          ...evaluation,
          toolCallId,
          approvalId,
          shouldExecute,
          effectiveArgs,
          constraintVersion,
          constraintChanges,
          status: "failed",
          error: err.message
        };
      }
    }

    return {
      ...evaluation,
      toolCallId,
      approvalId,
      shouldExecute,
      effectiveArgs,
      constraintVersion,
      constraintChanges
    };
  }

  /**
   * Alias for callTool that frames the SDK as the embedded runtime guard.
   */
  async guard(
    toolName: string,
    args: Record<string, unknown>,
    callback: (effectiveArgs?: Record<string, unknown>) => Promise<unknown>,
    context?: Record<string, unknown>
  ): Promise<ToolCallResult> {
    return this.callTool(toolName, args, callback, context);
  }

  /**
   * Polls the approval status until it's approved, rejected, or expired.
   */
  async waitForApproval(
    toolCallId: string,
    options: ApprovalWaitOptions = {}
  ): Promise<ApprovalWaitResult> {
    const intervalMs = options.intervalMs || 2000;
    const timeoutMs = options.timeoutMs || 60000;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      try {
        const data = await this.fetchAPI<any>(`/v1/tool-calls/${toolCallId}`, { method: "GET" });

        const status: ToolCallStatus = data.tool_call.status;
        const approval = data.approval;

        if (status === "approved" || status === "rejected" || status === "failed") {
          return {
            status: approval ? approval.status : status === "approved" ? "approved" : "rejected",
            approvalId: approval?.id || "unknown",
            toolCallId
          };
        }
      } catch (err) {
        console.warn(`[Enforra SDK] Error polling approval status:`, err);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    return {
      status: "expired",
      approvalId: "unknown",
      toolCallId
    };
  }

  /**
   * Helper that evaluates, waits for approval if required, and executes when approved.
   */
  async callToolAndWaitForApproval(
    toolName: string,
    args: Record<string, unknown>,
    callback: (effectiveArgs?: Record<string, unknown>) => Promise<unknown>,
    context?: Record<string, unknown>,
    options?: ApprovalWaitOptions
  ): Promise<ToolCallResult> {
    const result = await this.callTool(toolName, args, callback, context);

    if (result.decision === "require_approval" && result.status === "pending_approval") {
      const waitResult = await this.waitForApproval(result.toolCallId, options);

      if (waitResult.status === "approved") {
        try {
          const cbResult = await callback(result.effectiveArgs || args);
          await this.reportResult(result.toolCallId, "executed", cbResult);

          return {
            ...result,
            status: "executed",
            result: cbResult
          };
        } catch (err: any) {
          await this.reportResult(result.toolCallId, "failed", undefined, err.message);
          return {
            ...result,
            status: "failed",
            error: err.message
          };
        }
      } else {
        // Rejected or expired
        return {
          ...result,
          status: waitResult.status === "rejected" ? "rejected" : "failed",
          reason: `Approval was ${waitResult.status}`
        };
      }
    }

    return result;
  }

  private async reportResult(
    toolCallId: string,
    status: "executed" | "failed",
    result?: unknown,
    errorMessage?: string
  ) {
    try {
      await this.fetchAPI(`/v1/tool-calls/${toolCallId}/result`, {
        method: "POST",
        body: JSON.stringify({
          status,
          result: result ? (result as Record<string, unknown>) : undefined,
          error_message: errorMessage
        })
      });
    } catch (err) {
      console.warn(
        `[Enforra SDK] Failed to report execution result for tool call ${toolCallId}:`,
        err
      );
    }
  }

  // ──────────────────────────────────────────────
  // Cloud SDK Methods
  // ──────────────────────────────────────────────

  /**
   * Cloud decision check. Sends a lightweight request to POST /v1/decide
   * for cloud-hosted policy evaluation without requiring local agent/tool setup.
   */
  async check(input: {
    agent?: string;
    action: string;
    input?: Record<string, unknown>;
    context?: Record<string, unknown>;
    /**
     * Called when Enforra wants a second look before it decides. It gives a number from 0 (the user asked for this) to 10
     * (a text that the agent has read orders it), or `failed`. Offer it with `context.request_facts.second_look: 'ready'`.
     * When it throws, nothing is decided and the action does not run.
     */
    secondLook?: () => Promise<number | "failed">;
  }): Promise<CloudCheckResult> {
    try {
      const ask = (context: Record<string, unknown>) =>
        this.fetchAPI<any>("/v1/decide", {
          method: "POST",
          body: JSON.stringify({
            agent_key: input.agent || this.agentKey,
            tool_name: input.action,
            args_summary: input.input || {},
            context
          })
        });
      const context = input.context || {};
      let response = await ask(context);
      if (response.second_look === "wanted" && input.secondLook) {
        const found = await input.secondLook();
        response = await ask({
          ...context,
          request_facts: { ...Object(context.request_facts), second_look: found }
        });
      }

      const runtimeEventId = response.runtime_event_id as string;
      const approvalBindingDigest =
        typeof response.approval_binding_digest === "string"
          ? response.approval_binding_digest
          : undefined;
      if (runtimeEventId && approvalBindingDigest) {
        this.cloudApprovalBindings.set(runtimeEventId, approvalBindingDigest);
      }

      return {
        decision: response.decision,
        allow: response.should_execute === true,
        // Only a clear yes counts. "false" as a text would be true for JavaScript.
        shouldExecute: response.should_execute === true,
        reason: response.reason,
        runtimeEventId,
        approvalId: response.approval_id,
        approvalBindingDigest,
        quotaWarning: response.quota_warning,
        enforcementMode: response.enforcement_mode,
        constraints: response.constraints,
        constraintVersion: response.constraint_version,
        effectiveInput: response.effective_args,
        constraintChanges: response.constraint_changes,
        wouldHaveConstraintChanges: response.would_have_constraint_changes,
        constraintViolations: response.constraint_violations
      };
    } catch (err: any) {
      console.warn(
        `[Enforra SDK] Cloud check failed, defaulting to blocked. Error: ${err.message}`
      );
      return {
        decision: "block",
        allow: false,
        shouldExecute: false,
        reason: "Enforra Cloud API unreachable or returned an error",
        runtimeEventId: ""
      };
    }
  }

  /**
   * Registers the tools/actions declared by this connected agent so Discovery and
   * Agent Intelligence can reason about the connected surface without manual entry.
   */
  async registerCapabilities(input: {
    agentName?: string;
    purpose?: string;
    environment?: string;
    source?: "sdk" | "mcp" | "runtime" | "registry";
    tools: ConnectedCapabilityTool[];
    replaceExisting?: boolean;
  }): Promise<CapabilityRegistrationResult> {
    if (!Array.isArray(input.tools) || (input.tools.length === 0 && !input.replaceExisting)) {
      throw new Error("At least one capability tool is required unless replaceExisting=true");
    }
    return this.fetchAPI<CapabilityRegistrationResult>("/v1/agent-capabilities/register", {
      method: "POST",
      body: JSON.stringify({
        agent: {
          key: this.agentKey,
          name: input.agentName || this.agentKey,
          purpose: input.purpose || null,
          environment: input.environment || "development"
        },
        source: input.source || "sdk",
        replace_existing: input.replaceExisting === true,
        tools: input.tools.map((tool) => ({
          name: tool.name,
          display_name: tool.displayName ?? null,
          system: tool.system ?? null,
          description: tool.description ?? null,
          input_schema: tool.inputSchema ?? null,
          data_touched: tool.dataTouched ?? null,
          side_effect: tool.sideEffect ?? null,
          asset_metadata: tool.assetMetadata ?? null,
          environment: tool.environment || input.environment || "development"
        }))
      })
    });
  }

  /**
   * Convenience wrapper for MCP list_tools-style metadata. This registers
   * metadata only; it does not proxy MCP traffic or execute MCP tools.
   */
  async registerMcpTools(input: {
    serverName: string;
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    agentName?: string;
    purpose?: string;
    environment?: string;
  }): Promise<CapabilityRegistrationResult> {
    return this.registerCapabilities({
      agentName: input.agentName,
      purpose: input.purpose,
      environment: input.environment,
      source: "mcp",
      replaceExisting: true,
      tools: input.tools.map((tool) => ({
        name: tool.name,
        displayName: tool.name,
        system: input.serverName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        environment: input.environment
      }))
    });
  }

  /**
   * Registers a complete framework tool definition snapshot. This is a metadata
   * adapter only; Enforra does not execute framework tools or receive credentials.
   */
  async registerFrameworkTools(input: {
    framework: string;
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    agentName?: string;
    purpose?: string;
    environment?: string;
  }): Promise<CapabilityRegistrationResult> {
    if (!input.framework.trim()) throw new Error("framework is required");
    return this.registerCapabilities({
      agentName: input.agentName,
      purpose: input.purpose,
      environment: input.environment,
      source: "sdk",
      replaceExisting: true,
      tools: input.tools.map((tool) => ({
        name: tool.name,
        displayName: tool.name,
        system: input.framework.trim(),
        description: tool.description,
        inputSchema: tool.inputSchema,
        environment: input.environment
      }))
    });
  }

  /**
   * Polls the cloud decision status until approved, rejected, or expired.
   * Use after check() returns a require_approval decision.
   */
  /**
   * Registers security metadata for reusable agent skills. The registry stores
   * provenance and trust metadata only; Enforra does not fetch or execute skill code.
   */
  async registerSkills(input: {
    skills: Array<{
      name: string;
      version?: string;
      digest?: string;
      publisher?: string;
      sourceUri?: string;
      trust?: "trusted" | "review" | "untrusted" | "unknown";
      changed?: boolean;
      permissions?: string[];
      description?: string;
    }>;
    agentName?: string;
    purpose?: string;
    environment?: string;
  }): Promise<CapabilityRegistrationResult> {
    return this.registerCapabilities({
      agentName: input.agentName,
      purpose: input.purpose,
      environment: input.environment,
      source: "registry",
      replaceExisting: false,
      tools: input.skills.map((skill) => ({
        name: "skill." + skill.name + ".invoke",
        displayName: skill.name,
        system: "skill-registry",
        description: skill.description,
        environment: input.environment,
        assetMetadata: {
          kind: "skill",
          version: skill.version,
          digest: skill.digest,
          publisher: skill.publisher,
          sourceUri: skill.sourceUri,
          trust: skill.trust || "unknown",
          changed: skill.changed,
          permissions: skill.permissions
        }
      }))
    });
  }

  /**
   * Registers governed model endpoints without providing inference routing.
   */
  async registerModels(input: {
    models: Array<{
      name: string;
      provider?: string;
      region?: string;
      approved?: boolean;
      trustedForSensitiveData?: boolean;
      description?: string;
    }>;
    agentName?: string;
    purpose?: string;
    environment?: string;
  }): Promise<CapabilityRegistrationResult> {
    return this.registerCapabilities({
      agentName: input.agentName,
      purpose: input.purpose,
      environment: input.environment,
      source: "registry",
      replaceExisting: false,
      tools: input.models.map((model) => ({
        name: "model." + model.name + ".invoke",
        displayName: model.name,
        system: model.provider || "model",
        description: model.description,
        environment: input.environment,
        assetMetadata: {
          kind: "model",
          provider: model.provider,
          region: model.region,
          approved: model.approved,
          trustedForSensitiveData: model.trustedForSensitiveData
        }
      }))
    });
  }

  /**
   * Govern a Cloud action end-to-end. Approval-required actions execute only
   * after the exact approval binding is verified, using the governed effective input.
   */
  async guardCloud(
    input: {
      agent?: string;
      action: string;
      input?: Record<string, unknown>;
      context?: Record<string, unknown>;
      /** See check(). */
      secondLook?: () => Promise<number | "failed">;
    },
    callback: (
      effectiveInput: Record<string, unknown>,
      decision: CloudCheckResult
    ) => Promise<unknown>,
    options: { intervalMs?: number; timeoutMs?: number } = {}
  ): Promise<CloudGuardResult> {
    const decision = await this.check({
      ...input,
      context: {
        ...(input.context || {}),
        enforra_guard: {
          version: 1,
          placement: "execution_boundary"
        }
      }
    });
    const effectiveInput = decision.effectiveInput ?? input.input ?? {};

    if (decision.shouldExecute) {
      try {
        const result = await callback(effectiveInput, decision);
        return { ...decision, status: "executed", result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...decision, status: "failed", error: message };
      }
    }

    if (
      decision.decision !== "require_approval" ||
      !decision.runtimeEventId ||
      !decision.approvalBindingDigest
    ) {
      return { ...decision, status: "blocked" };
    }

    const approval = await this.waitForDecision(decision.runtimeEventId, {
      ...options,
      expectedApprovalBindingDigest: decision.approvalBindingDigest
    });
    if (!approval.approved || approval.status !== "approved") {
      const rejectedStatus: Exclude<CloudDecisionWaitResult["status"], "approved"> =
        approval.status === "approved" ? "binding_mismatch" : approval.status;
      return {
        ...decision,
        status: rejectedStatus,
        reason:
          rejectedStatus === "binding_mismatch"
            ? "Approval binding verification failed."
            : "Approval was " + rejectedStatus + "."
      };
    }

    try {
      await this.claimCloudDecisionExecution(
        decision.runtimeEventId,
        decision.approvalBindingDigest
      );
    } catch (claimError) {
      const message = claimError instanceof Error ? claimError.message : String(claimError);
      return {
        ...decision,
        status: "claim_rejected",
        reason: "Approved action could not be claimed for one-time execution: " + message
      };
    }

    try {
      const result = await callback(effectiveInput, decision);
      try {
        await this.reportCloudDecisionResult(
          decision.runtimeEventId,
          decision.approvalBindingDigest,
          "executed"
        );
        return {
          ...decision,
          status: "executed",
          result,
          executionReceiptVerified: true
        };
      } catch (receiptError) {
        console.warn(
          "[Enforra SDK] Bound action executed but execution receipt could not be verified:",
          receiptError
        );
        return {
          ...decision,
          status: "executed_unverified",
          result,
          executionReceiptVerified: false
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        await this.reportCloudDecisionResult(
          decision.runtimeEventId,
          decision.approvalBindingDigest,
          "failed",
          message
        );
      } catch (receiptError) {
        console.warn("[Enforra SDK] Failed to report bound Cloud action failure:", receiptError);
      }
      return {
        ...decision,
        status: "failed",
        error: message,
        executionReceiptVerified: false
      };
    }
  }

  private async claimCloudDecisionExecution(
    runtimeEventId: string,
    approvalBindingDigest: string
  ): Promise<void> {
    const answer = await this.fetchAPI<{ claimed?: unknown }>(
      "/v1/decide/" + encodeURIComponent(runtimeEventId) + "/claim",
      {
        method: "POST",
        body: JSON.stringify({
          approval_binding_digest: approvalBindingDigest
        })
      }
    );
    if (answer?.claimed !== true)
      throw new Error("Enforra did not confirm that this action may run once.");
  }

  private async reportCloudDecisionResult(
    runtimeEventId: string,
    approvalBindingDigest: string,
    status: "executed" | "failed",
    errorMessage?: string
  ): Promise<void> {
    await this.fetchAPI("/v1/decide/" + encodeURIComponent(runtimeEventId) + "/result", {
      method: "POST",
      body: JSON.stringify({
        status,
        approval_binding_digest: approvalBindingDigest,
        ...(errorMessage ? { error_message: errorMessage } : {})
      })
    });
  }

  async waitForDecision(
    runtimeEventId: string,
    options: {
      intervalMs?: number;
      timeoutMs?: number;
      expectedApprovalBindingDigest?: string;
    } = {}
  ): Promise<CloudDecisionWaitResult> {
    const intervalMs = options.intervalMs || 2000;
    const timeoutMs = options.timeoutMs || 60000;
    const startTime = Date.now();
    const expectedApprovalBindingDigest =
      options.expectedApprovalBindingDigest || this.cloudApprovalBindings.get(runtimeEventId);

    while (Date.now() - startTime < timeoutMs) {
      try {
        const data = await this.fetchAPI<any>(`/v1/decide/${runtimeEventId}/status`, {
          method: "GET"
        });

        if (data.approved === true) {
          const serverDigest =
            typeof data.approval_binding_digest === "string"
              ? data.approval_binding_digest
              : undefined;
          const bindingVerified = Boolean(
            expectedApprovalBindingDigest &&
            serverDigest &&
            expectedApprovalBindingDigest === serverDigest
          );
          this.cloudApprovalBindings.delete(runtimeEventId);
          if (!bindingVerified) {
            return {
              status: "binding_mismatch",
              approved: false,
              runtimeEventId,
              approvalBindingDigest: serverDigest,
              bindingVerified: false
            };
          }
          return {
            status: "approved",
            approved: true,
            runtimeEventId,
            approvalBindingDigest: serverDigest,
            bindingVerified: true
          };
        }
        if (data.status === "rejected" || data.approval_status === "rejected") {
          this.cloudApprovalBindings.delete(runtimeEventId);
          return {
            // An approval nobody answered in time has the status "rejected" too. Only approval_status tells them apart.
            status: data.approval_status === "expired" ? "expired" : "rejected",
            approved: false,
            runtimeEventId,
            approvalBindingDigest:
              typeof data.approval_binding_digest === "string"
                ? data.approval_binding_digest
                : undefined,
            bindingVerified: expectedApprovalBindingDigest
              ? data.approval_binding_digest === expectedApprovalBindingDigest
              : false
          };
        }
      } catch (err) {
        console.warn(`[Enforra SDK] Error polling decision status:`, err);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    this.cloudApprovalBindings.delete(runtimeEventId);
    return {
      status: "expired",
      approved: false,
      runtimeEventId,
      approvalBindingDigest: expectedApprovalBindingDigest,
      bindingVerified: false
    };
  }
}

export type ConnectedCapabilityTool = {
  name: string;
  displayName?: string;
  system?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  dataTouched?: string[] | Record<string, unknown>;
  sideEffect?: string;
  environment?: string;
  assetMetadata?: {
    kind?: "tool" | "api" | "mcp" | "model" | "skill" | "data_source" | "agent";
    version?: string;
    digest?: string;
    publisher?: string;
    sourceUri?: string;
    trust?: "trusted" | "review" | "untrusted" | "unknown";
    changed?: boolean;
    permissions?: string[];
    provider?: string;
    region?: string;
    approved?: boolean;
    trustedForSensitiveData?: boolean;
  };
};

export type CapabilityRegistrationResult = {
  agentProfile?: Record<string, unknown>;
  agentCapabilities?: Record<string, unknown>[];
  capabilities?: Record<string, unknown>[];
  created?: number;
  updated?: number;
  removed?: number;
  removedToolNames?: string[];
};

// ──────────────────────────────────────────────
// Cloud SDK Result Types
// ──────────────────────────────────────────────

export type CloudCheckResult = {
  decision: string;
  allow: boolean;
  shouldExecute: boolean;
  reason: string;
  runtimeEventId: string;
  approvalId?: string;
  approvalBindingDigest?: string;
  quotaWarning?: boolean;
  /** With `observe`, Enforra only watches this call and stops nothing. */
  enforcementMode?: "observe" | "enforce";
  constraints?: ParameterConstraint[];
  constraintVersion?: number;
  effectiveInput?: Record<string, unknown>;
  constraintChanges?: ParameterConstraintChange[];
  wouldHaveConstraintChanges?: ParameterConstraintChange[];
  constraintViolations?: ParameterConstraintViolation[];
};

export type CloudGuardResult = CloudCheckResult & {
  status:
    | "executed"
    | "executed_unverified"
    | "failed"
    | "blocked"
    | "rejected"
    | "expired"
    | "binding_mismatch"
    | "claim_rejected";
  result?: unknown;
  error?: string;
  executionReceiptVerified?: boolean;
};

export type CloudDecisionWaitResult = {
  status: "approved" | "rejected" | "expired" | "binding_mismatch";
  approved: boolean;
  runtimeEventId: string;
  approvalBindingDigest?: string;
  bindingVerified?: boolean;
};
