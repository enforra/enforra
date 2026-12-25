/** The types of the Enforra SDK that this package uses. */
export const DECISIONS = {
  ALLOW: "allow",
  BLOCK: "block",
  REQUIRE_APPROVAL: "require_approval",
  LOG_ONLY: "log_only"
} as const;

export type Decision = (typeof DECISIONS)[keyof typeof DECISIONS];

export const TOOL_CALL_STATUSES = {
  ALLOWED: "allowed",
  EXECUTED: "executed",
  BLOCKED: "blocked",
  PENDING_APPROVAL: "pending_approval",
  APPROVED: "approved",
  REJECTED: "rejected",
  FAILED: "failed",
  LOGGED: "logged"
} as const;

export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[keyof typeof TOOL_CALL_STATUSES];

export const APPROVAL_STATUSES = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  EXPIRED: "expired"
} as const;

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[keyof typeof APPROVAL_STATUSES];

export type ParameterConstraint =
  | { type: "max_number"; field: string; max: number }
  | { type: "max_items"; field: string; maxItems: number }
  | { type: "allowed_values"; field: string; values: Array<string | number | boolean> }
  | { type: "allowed_prefixes"; field: string; prefixes: string[] };

export type ParameterConstraintChange = {
  field: string;
  type: ParameterConstraint["type"];
  action: "clamped" | "truncated";
};

export type ParameterConstraintViolation = {
  field: string;
  type: ParameterConstraint["type"];
  reason: "missing_field" | "type_mismatch" | "not_allowed" | "invalid_constraint";
};

export type EnforraConfig = {
  apiKey: string;
  agentKey: string;
  baseUrl: string;
  timeoutMs?: number;
};

export type ToolCallResult = {
  toolCallId: string;
  decision: Decision;
  status: ToolCallStatus;
  shouldExecute: boolean;
  reason: string;
  approvalId?: string;
  constraints?: ParameterConstraint[];
  effectiveArgs?: Record<string, unknown>;
  constraintVersion?: number;
  constraintChanges?: ParameterConstraintChange[];
  result?: unknown;
  error?: string;
};

export type ApprovalWaitOptions = {
  intervalMs?: number;
  timeoutMs?: number;
};

export type ApprovalWaitResult = {
  status: ApprovalStatus;
  approvalId: string;
  toolCallId: string;
};
