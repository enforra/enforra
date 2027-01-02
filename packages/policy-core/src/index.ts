import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import { describeError } from "./errors.js";

export { describeError };

const decisions = ["allow", "block", "require_approval", "log_only"] as const;
const operators = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "includes",
  "not_includes"
] as const;

export type Decision = (typeof decisions)[number];
export type ConditionOperator = (typeof operators)[number];
export type PolicyConditionGroupOperator = "all" | "any";

export interface ToolCallInput {
  agent: string;
  tool: string;
  args: Record<string, unknown>;
  context?: Record<string, unknown>;
}

export interface PolicyEvaluationResult {
  decision: Decision;
  matchedPolicyId?: string;
  reason: string;
  evaluatedAt: string;
  policyVersion: 1;
  enforcementMode?: "enforce" | "observe";
  observedDecision?: Decision;
}

export interface PolicyCheckTrace {
  type: "agent" | "tool" | "condition" | "condition_group";
  field: string;
  operator: "eq" | ConditionOperator | PolicyConditionGroupOperator;
  expectedValue: unknown;
  actualValue: unknown;
  passed: boolean;
  reason?: string;
  group?: PolicyConditionGroupOperator;
}

export interface PolicyRuleTrace {
  policyId: string;
  priority?: number;
  matched: boolean;
  checks: PolicyCheckTrace[];
  failureReasons: string[];
}

export interface PolicyEvaluationOrderEntry {
  policyId: string;
  priority?: number;
}

export interface PolicyEvaluationTrace {
  evaluatedPolicyIds: string[];
  evaluationOrder: PolicyEvaluationOrderEntry[];
  policies: PolicyRuleTrace[];
  finalMatchedPolicyId?: string;
  finalDecision: Decision;
  usedDefaultDecision: boolean;
}

export interface PolicyEvaluationResultWithTrace extends PolicyEvaluationResult {
  trace: PolicyEvaluationTrace;
}

export interface PolicyCondition {
  field: string;
  operator: ConditionOperator;
  value: string | number | boolean;
}

export interface PolicyConditionGroup {
  all?: PolicyCondition[];
  any?: PolicyCondition[];
}

export interface PolicyMatch {
  agent?: string;
  tool?: string;
}

export interface PolicyRule {
  id: string;
  description?: string;
  priority?: number;
  match: PolicyMatch;
  conditions?: PolicyCondition[] | PolicyConditionGroup;
  decision: Decision;
}

export interface PolicyFile {
  version: 1;
  mode?: "enforce" | "observe";
  observe_only?: boolean;
  defaults?: {
    decision?: Decision;
  };
  policies: PolicyRule[];
}

/** In a match, "*" stands for every agent or every tool. */
const ANY_NAME = "*";
const numericOperators: ReadonlySet<ConditionOperator> = new Set(["gt", "gte", "lt", "lte"]);
const textOperators: ReadonlySet<ConditionOperator> = new Set([
  "contains",
  "not_contains",
  "starts_with",
  "ends_with"
]);

// A rule that can never match is worse than an error: a block rule would quietly not block. So whatever cannot work is
// refused here, when the policy is loaded.
const conditionSchema = z
  .object({
    field: z.string().min(1),
    operator: z.enum(operators),
    value: z.union([z.string(), z.number(), z.boolean()], "must be a text, a number, true or false")
  })
  .strict()
  .superRefine((condition, context) => {
    if (!isRootedField(condition.field)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `field must start with "args." or "context.", received "${condition.field}"`,
        path: ["field"]
      });
    }

    if (numericOperators.has(condition.operator) && typeof condition.value !== "number") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `operator ${condition.operator} needs a number without quotes`,
        path: ["value"]
      });
    }

    // Without quotes, 2.0 would be looked for as "2".
    if (textOperators.has(condition.operator) && typeof condition.value !== "string") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `operator ${condition.operator} needs a text: put the value in quotes`,
        path: ["value"]
      });
    }
  });

const conditionGroupSchema = z
  .object({
    all: z.array(conditionSchema).min(1).optional(),
    any: z.array(conditionSchema).min(1).optional()
  })
  .strict()
  .superRefine((group, context) => {
    if (group.all === undefined && group.any === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "condition group must include all or any"
      });
    }
  });

const conditionListSchema = z.array(conditionSchema).min(1);

/** A union would only say "Invalid input", and not in which condition the mistake is. */
const conditionsSchema = z.unknown().transform((conditions, context): PolicyRule["conditions"] => {
  const { data, error } = Array.isArray(conditions)
    ? conditionListSchema.safeParse(conditions)
    : conditionGroupSchema.safeParse(conditions);
  error?.issues.forEach((issue) => context.addIssue({ ...issue }));
  return data;
});

const matchNameSchema = z
  .string()
  .min(1)
  .refine((name) => name === ANY_NAME || !name.includes(ANY_NAME), {
    message: 'patterns are not supported: use the exact name, or "*" for all'
  });

const policyMatchSchema = z
  .object({
    agent: matchNameSchema.optional(),
    tool: matchNameSchema.optional()
  })
  .strict();

const policyRuleSchema = z
  .object({
    id: z.string().min(1),
    description: z.string().optional(),
    priority: z.number().int().positive().optional(),
    match: policyMatchSchema,
    conditions: conditionsSchema.optional(),
    decision: z.enum(decisions)
  })
  .strict()
  .superRefine((rule, context) => {
    if (
      rule.match.agent === undefined &&
      rule.match.tool === undefined &&
      rule.conditions === undefined
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "policy rule must include match.agent, match.tool, or conditions",
        path: ["match"]
      });
    }
  });

const policyFileSchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["enforce", "observe"]).optional(),
    observe_only: z.boolean().optional(),
    defaults: z
      .object({
        decision: z.enum(decisions).optional()
      })
      .strict()
      .optional(),
    policies: z.array(policyRuleSchema)
  })
  .strict();

/** An error says which file it is about, and every mistake in it on a line of its own. */
export async function loadPolicyFile(path: string): Promise<PolicyFile> {
  const source = await readFile(path, "utf8");
  try {
    return parsePolicyYaml(source);
  } catch (error) {
    // Without `cause`: Node.js prints that too, and then the raw data is back.
    throw new Error(describeError(error, path));
  }
}

export function parsePolicyYaml(source: string): PolicyFile {
  return policyFileSchema.parse(readYaml(source));
}

/** Without quotes, YAML 1.1 reads them as true, false or another number, and YAML 1.2 as a text or as they stand there. */
const readInTwoWays =
  /^(?:yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|[-+]?0[0-9_]*[0-9]|[-+]?[0-9]+_[0-9_]*(?:\.[0-9_]*)?|0b[01_]+)$/;

/** A rule with `value: yes` never matched `true` here, and always did in other programs. So nobody has to guess. */
function readYaml(source: string): unknown {
  const lineCounter = new YAML.LineCounter();
  const document = YAML.parseDocument(source, { lineCounter });
  const [problem] = document.errors;
  if (problem !== undefined) {
    throw problem;
  }

  YAML.visit(document, {
    Scalar: (_key, { type, source: text = "", range }) => {
      if (type === "PLAIN" && readInTwoWays.test(text)) {
        const { line } = lineCounter.linePos(range?.[0] ?? 0);
        throw new Error(`policy file, line ${line}: ${howToWrite(text)}`);
      }
    }
  });
  return document.toJS() as unknown;
}

function howToWrite(text: string): string {
  const other = /^(?:yes|on)$/i.test(text)
    ? "true"
    : /^(?:no|off)$/i.test(text)
      ? "false"
      : "the number in the usual way";
  return `write ${other}, or put "${text}" in quotes. Without quotes, programs read it in two ways`;
}

export function evaluatePolicy(
  policyFile: PolicyFile,
  input: ToolCallInput
): PolicyEvaluationResult {
  const matchedPolicy = getPoliciesInEvaluationOrder(policyFile.policies).find(
    (policy) => tracePolicyRule(policy, input).matched
  );
  const observedDecision = matchedPolicy?.decision ?? policyFile.defaults?.decision ?? "block";
  const enforcementMode =
    policyFile.mode === "observe" || policyFile.observe_only === true ? "observe" : "enforce";

  let decision = observedDecision;
  if (enforcementMode === "observe") {
    decision =
      observedDecision === "block" || observedDecision === "require_approval"
        ? "allow"
        : observedDecision;
  }

  return {
    decision,
    matchedPolicyId: matchedPolicy?.id,
    reason: matchedPolicy
      ? `matched policy ${matchedPolicy.id}`
      : `no matching policy; default decision ${observedDecision}`,
    evaluatedAt: new Date().toISOString(),
    policyVersion: policyFile.version,
    enforcementMode,
    observedDecision
  };
}

export function evaluatePolicyWithTrace(
  policyFile: PolicyFile,
  input: ToolCallInput
): PolicyEvaluationResultWithTrace {
  const policyTraces: PolicyRuleTrace[] = [];
  let matchedPolicy: PolicyRule | undefined;
  const policiesInEvaluationOrder = getPoliciesInEvaluationOrder(policyFile.policies);

  for (const policy of policiesInEvaluationOrder) {
    const policyTrace = tracePolicyRule(policy, input);
    policyTraces.push(policyTrace);

    if (policyTrace.matched) {
      matchedPolicy = policy;
      break;
    }
  }

  const observedDecision = matchedPolicy?.decision ?? policyFile.defaults?.decision ?? "block";
  const enforcementMode =
    policyFile.mode === "observe" || policyFile.observe_only === true ? "observe" : "enforce";

  let decision = observedDecision;
  if (enforcementMode === "observe") {
    decision =
      observedDecision === "block" || observedDecision === "require_approval"
        ? "allow"
        : observedDecision;
  }

  const evaluatedAt = new Date().toISOString();

  return {
    decision,
    matchedPolicyId: matchedPolicy?.id,
    reason: matchedPolicy
      ? `matched policy ${matchedPolicy.id}`
      : `no matching policy; default decision ${observedDecision}`,
    evaluatedAt,
    policyVersion: policyFile.version,
    enforcementMode,
    observedDecision,
    trace: {
      evaluatedPolicyIds: policyTraces.map((policyTrace) => policyTrace.policyId),
      evaluationOrder: policiesInEvaluationOrder.map((policy) => ({
        policyId: policy.id,
        priority: policy.priority
      })),
      policies: policyTraces,
      finalMatchedPolicyId: matchedPolicy?.id,
      finalDecision: decision,
      usedDefaultDecision: matchedPolicy === undefined
    }
  };
}

function tracePolicyRule(policy: PolicyRule, input: ToolCallInput): PolicyRuleTrace {
  const matchChecks = traceMatchChecks(policy.match, input);
  const conditionTrace = traceConditions(policy, input);
  const checks = [...matchChecks, ...conditionTrace.checks];
  const matchPassed = matchChecks.every((check) => check.passed);
  const matched = matchPassed && conditionTrace.passed;
  const failureReasons = [
    ...matchChecks.filter((check) => !check.passed),
    ...conditionTrace.failureChecks
  ].map((check) => check.reason ?? `${check.field} did not match`);

  return {
    policyId: policy.id,
    priority: policy.priority,
    matched,
    checks,
    failureReasons
  };
}

function getPoliciesInEvaluationOrder(policies: PolicyRule[]): PolicyRule[] {
  return policies
    .map((policy, index) => ({ policy, index }))
    .sort((left, right) => {
      const leftPriority = left.policy.priority;
      const rightPriority = right.policy.priority;

      if (leftPriority !== undefined && rightPriority !== undefined) {
        return leftPriority === rightPriority
          ? left.index - right.index
          : leftPriority - rightPriority;
      }

      if (leftPriority !== undefined) {
        return -1;
      }

      if (rightPriority !== undefined) {
        return 1;
      }

      return left.index - right.index;
    })
    .map((entry) => entry.policy);
}

function traceMatchChecks(match: PolicyMatch, input: ToolCallInput): PolicyCheckTrace[] {
  const checks: PolicyCheckTrace[] = [];

  if (match.agent !== undefined) {
    const passed = matchesName(match.agent, input.agent);
    checks.push({
      type: "agent",
      field: "agent",
      operator: "eq",
      expectedValue: match.agent,
      actualValue: input.agent,
      passed,
      reason: passed ? undefined : `agent expected ${match.agent}, received ${input.agent}`
    });
  }

  if (match.tool !== undefined) {
    const passed = matchesName(match.tool, input.tool);
    checks.push({
      type: "tool",
      field: "tool",
      operator: "eq",
      expectedValue: match.tool,
      actualValue: input.tool,
      passed,
      reason: passed ? undefined : `tool expected ${match.tool}, received ${input.tool}`
    });
  }

  return checks;
}

function matchesName(expected: string, actual: string): boolean {
  return expected === ANY_NAME || expected === actual;
}

interface ConditionTraceResult {
  checks: PolicyCheckTrace[];
  failureChecks: PolicyCheckTrace[];
  passed: boolean;
}

function traceConditions(
  { conditions, decision }: PolicyRule,
  input: ToolCallInput
): ConditionTraceResult {
  if (conditions === undefined) {
    return {
      checks: [],
      failureChecks: [],
      passed: true
    };
  }

  if (Array.isArray(conditions)) {
    const checks = conditions.map((condition) => traceConditionCheck(condition, input, decision));
    return {
      checks,
      failureChecks: checks.filter((check) => !check.passed),
      passed: checks.every((check) => check.passed)
    };
  }

  return traceConditionGroup(conditions, input, decision);
}

function traceConditionGroup(
  conditions: PolicyConditionGroup,
  input: ToolCallInput,
  decision: Decision
): ConditionTraceResult {
  const checks: PolicyCheckTrace[] = [];
  const failureChecks: PolicyCheckTrace[] = [];
  let passed = true;

  if (conditions.all !== undefined) {
    const allChecks = conditions.all.map((condition) =>
      traceConditionCheck(condition, input, decision, "all")
    );
    const allPassed = allChecks.every((check) => check.passed);
    const summary = createConditionGroupCheck("all", allChecks, allPassed);
    checks.push(summary, ...allChecks);
    if (!allPassed) {
      failureChecks.push(summary);
      passed = false;
    }
  }

  if (conditions.any !== undefined) {
    const anyChecks = conditions.any.map((condition) =>
      traceConditionCheck(condition, input, decision, "any")
    );
    const anyPassed = anyChecks.some((check) => check.passed);
    const summary = createConditionGroupCheck("any", anyChecks, anyPassed);
    checks.push(summary, ...anyChecks);
    if (!anyPassed) {
      failureChecks.push(summary);
      passed = false;
    }
  }

  return {
    checks,
    failureChecks,
    passed
  };
}

function createConditionGroupCheck(
  group: PolicyConditionGroupOperator,
  checks: PolicyCheckTrace[],
  passed: boolean
): PolicyCheckTrace {
  const passedCount = checks.filter((check) => check.passed).length;
  const expectedValue =
    group === "all" ? "every condition passes" : "at least one condition passes";

  return {
    type: "condition_group",
    field: `conditions.${group}`,
    operator: group,
    expectedValue,
    actualValue: `${passedCount}/${checks.length} passed`,
    passed,
    group,
    reason: passed
      ? undefined
      : `conditions.${group} failed; ${passedCount}/${checks.length} passed`
  };
}

function traceConditionCheck(
  condition: PolicyCondition,
  input: ToolCallInput,
  decision: Decision,
  group?: PolicyConditionGroupOperator
): PolicyCheckTrace {
  const actualValue = getPathValue(input, condition.field);
  const passed = evaluateCondition(condition, actualValue, decision);

  return {
    type: "condition",
    field: condition.field,
    operator: condition.operator,
    expectedValue: condition.value,
    actualValue,
    passed,
    group,
    reason: passed
      ? undefined
      : `${condition.field} ${condition.operator} ${condition.value} failed; actual ${describeValue(actualValue)}`
  };
}

/**
 * The model writes the arguments. `String` throws for an object with a field "toString", and for a thousand lists in
 * each other.
 */
function describeValue(value: unknown): string {
  if (Array.isArray(value)) {
    return "a list";
  }
  return typeof value === "object" && value !== null ? "an object" : String(value);
}

function evaluateCondition(
  condition: PolicyCondition,
  actual: unknown,
  decision: Decision
): boolean {
  if (actual === undefined) {
    return false;
  }

  switch (condition.operator) {
    // A text, a number and true or false can only be compared with their own kind, and null, a list or an object with
    // none. What cannot be compared can stop a call, and never let one through.
    case "eq":
      return actual === condition.value || (stops(decision) && isSwitch(actual, condition.value));
    case "neq":
      return typeof actual === typeof condition.value
        ? actual !== condition.value
        : stops(decision);
    case "gt":
      return compareNumbers(actual, condition.value, (left, right) => left > right);
    case "gte":
      return compareNumbers(actual, condition.value, (left, right) => left >= right);
    case "lt":
      return compareNumbers(actual, condition.value, (left, right) => left < right);
    case "lte":
      return compareNumbers(actual, condition.value, (left, right) => left <= right);
    // Texts and lists have operators of their own. Otherwise, a model could send a path as a list with one path in it,
    // and "contains no .env" would be true for that list.
    case "contains":
      return typeof actual === "string" && actual.includes(String(condition.value));
    case "not_contains":
      return typeof actual === "string" && !actual.includes(String(condition.value));
    case "starts_with":
      return typeof actual === "string" && actual.startsWith(String(condition.value));
    case "ends_with":
      return typeof actual === "string" && actual.endsWith(String(condition.value));
    case "includes":
      return Array.isArray(actual) && actual.includes(condition.value);
    case "not_includes":
      return Array.isArray(actual) && !actual.includes(condition.value);
  }
}

function stops(decision: Decision): boolean {
  return decision === "block" || decision === "require_approval";
}

/** Many programs write 1 for true and 0 for false. */
function isSwitch(actual: unknown, expected: string | number | boolean): boolean {
  const kinds = [typeof actual, typeof expected].sort().join();
  return kinds === "boolean,number" && Number(actual) === Number(expected);
}

function compareNumbers(
  actual: unknown,
  expected: string | number | boolean,
  compare: (left: number, right: number) => boolean
): boolean {
  if (
    typeof actual !== "number" ||
    typeof expected !== "number" ||
    Number.isNaN(actual) ||
    Number.isNaN(expected)
  ) {
    return false;
  }

  return compare(actual, expected);
}

function isRootedField(field: string): boolean {
  const [root, ...path] = field.split(".");
  return (
    (root === "args" || root === "context") &&
    path.length > 0 &&
    path.every((segment) => segment.length > 0)
  );
}

function getPathValue(input: ToolCallInput, field: string): unknown {
  const [root, ...path] = field.split(".");
  if (path.length === 0) {
    return undefined;
  }

  const rootValue = root === "args" ? input.args : root === "context" ? input.context : undefined;
  return path.reduce<unknown>((current, segment) => {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }

    return current[segment];
  }, rootValue);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
