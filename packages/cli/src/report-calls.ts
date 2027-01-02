export type AuditDecision = "allow" | "block" | "require_approval" | "log_only";

export interface CallEvent {
  agent?: string;
  tool?: string;
  decision?: AuditDecision;
  /** Only when observe mode let a call run that a rule would have stopped. */
  observedDecision?: AuditDecision;
  matchedPolicyId?: string;
  status?: string;
}

/** What agents wanted to do. In the log, a call that ran has two events: one from before, and one from afterwards. */
export interface CallSummary {
  total: number;
  allow: number;
  block: number;
  require_approval: number;
  log_only: number;
  /** The tool ran and ended with an error. */
  failed: number;
  /** Observe mode stops nothing. These two say what enforcing would have stopped. */
  wouldHaveBlocked: number;
  wouldHaveRequiredApproval: number;
  agents: Record<string, number>;
  tools: Record<string, number>;
  /** Which rule decided. */
  rules: Record<string, number>;
  /** No rule fitted, so the default decided. Not an entry of `rules`, because a rule can have any name. */
  withoutRule: number;
}

const statusBefore = "decision_logged";
const statusesAfterwards: ReadonlySet<string> = new Set(["executed", "logged", "failed"]);

/** Keeps the event from before a tool ran. The one from afterwards stays only when the first is missing. */
export function oneEventPerCall<T extends CallEvent>(events: readonly T[]): T[] {
  const running = new Map<string, number>();

  return events.filter(({ agent, tool, decision, matchedPolicyId, status = "" }) => {
    const call = JSON.stringify([agent, tool, decision, matchedPolicyId]);
    const count = running.get(call) ?? 0;

    if (status === statusBefore) {
      running.set(call, count + 1);
      return true;
    }
    if (statusesAfterwards.has(status) && count > 0) {
      running.set(call, count - 1);
      return false;
    }
    return true;
  });
}

export function summarizeCalls(events: readonly CallEvent[]): CallSummary {
  const calls = oneEventPerCall(events);
  const decided = (decision: AuditDecision): number =>
    calls.filter((call) => call.decision === decision).length;
  const observed = (decision: AuditDecision): number =>
    calls.filter((call) => call.observedDecision === decision).length;

  return {
    total: calls.length,
    allow: decided("allow"),
    block: decided("block"),
    require_approval: decided("require_approval"),
    log_only: decided("log_only"),
    failed: events.filter(({ status }) => status === "failed").length,
    wouldHaveBlocked: observed("block"),
    wouldHaveRequiredApproval: observed("require_approval"),
    agents: countBy(calls, ({ agent }) => agent),
    tools: countBy(calls, ({ tool }) => tool),
    rules: countBy(calls, ({ matchedPolicyId }) => matchedPolicyId),
    withoutRule: calls.filter(({ matchedPolicyId }) => matchedPolicyId === undefined).length
  };
}

/** The most frequent name comes first. */
export function countBy<T>(
  items: readonly T[],
  nameOf: (item: T) => string | undefined
): Record<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = nameOf(item);
    if (name !== undefined) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }

  return Object.fromEntries(
    [...counts].sort(
      ([leftName, left], [rightName, right]) => right - left || leftName.localeCompare(rightName)
    )
  );
}
