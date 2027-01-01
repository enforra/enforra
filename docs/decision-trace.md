# Decision Trace

Decision trace explains why Enforra returned a policy decision for a tool call.

It is useful when a policy author needs to understand why a tool call was allowed, blocked, marked as requiring approval, logged, or sent to the default decision.

## Explain one call from the CLI

From the repository root, try a refund of 20 against the starter policy:

```bash
npx @enforra/cli explain --policy policies/starter/support-agent.yaml \
  --agent support-agent --tool stripe.refund --args '{"amount":20}'
```

The CLI prints `Decision: allow` and `Rule: allow-small-refunds`. The trace shows why the higher-priority rules missed. The amount exceeds neither 500 nor 50. Change it to 250 to see `require_approval`, or 501 to see `block`.

- Supply `--agent` and `--tool`. Without `--policy`, the CLI reads `policies/enforra.yaml`.
- Use JSON objects for `--args` and `--context`, for example `--context '{"environment":"production"}'`. Each defaults to `{}`.
- Rules appear in evaluation order up to the first match. If none match, the CLI identifies the default. In observe mode it also shows the decision under enforcement.

The command never invokes the tool or writes an audit log. A successful explanation exits with 0 for any decision, including a block. Invalid input or a policy that cannot load returns 1.

Use sample data. The CLI masks recognized sensitive values in checks, but command history and trace output can still contain private data.

## What Trace Includes

`evaluatePolicyWithTrace` returns the normal policy evaluation result plus a `trace` object.

The trace includes:

- policy IDs evaluated in order
- effective evaluation order after priority sorting
- policy priority when present
- whether each evaluated policy matched
- why a policy did not match
- agent and tool match checks
- condition checks for `args.*` and `context.*`
- condition group checks for `conditions.all` and `conditions.any`
- actual values
- expected values
- operators
- pass/fail status for each check
- final matched policy ID
- final decision
- whether a default decision was used

## Example

```ts
import { evaluatePolicyWithTrace } from "@enforra/policy-core";

const result = evaluatePolicyWithTrace(policyFile, {
  agent: "support-agent",
  tool: "stripe.refund",
  args: { amount: 250 },
  context: { environment: "production" }
});

console.log(result.decision);
console.log(result.trace.finalMatchedPolicyId);
console.log(result.trace.policies);
```

Grouped conditions appear as summary checks plus individual condition checks. For example, an `any` group that matched one of two conditions records `conditions.any` as passed with `1/2 passed`, while still showing the failed alternative condition for debugging.

When policies use `priority`, trace output uses the effective priority order. Lower priority numbers appear earlier, same-priority policies keep file order, and unprioritized policies come after prioritized policies.

## Trace vs Audit Logs

Decision trace is in-memory developer output.

Audit logs are persisted local JSONL events written by `@enforra/local-audit`.

Important differences:

- trace is for debugging and policy authoring
- audit logs are for local evidence of decisions and execution status
- trace is not redacted by policy-core
- audit logs redact common secret fields and error patterns before writing

Do not persist raw trace output if your tool-call input may contain sensitive values.

## Use Trace in Policy Tests

The policy simulator supports `--trace`.

```bash
node packages/policy-simulator/dist/cli.js \
  --policy policies/starter/support-agent.yaml \
  --cases examples/quickstart/support-refund-node/policy-cases.yaml \
  --trace
```

Normal policy test output stays concise. When `--trace` is enabled, failed cases include trace details to show why the actual decision differed from the expected decision.

## Limitations

- Trace does not execute tool callbacks.
- Trace does not test audit logging.
- The raw trace returned by policy-core is not redacted.
- Trace does not detect prompt injection.
- Trace does not prove every application tool call is routed through Enforra.

Use decision trace with policy tests, SDK tests, and code review for risky tool wiring.
