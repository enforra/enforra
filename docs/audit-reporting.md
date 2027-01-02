# Audit Reporting

`npx @enforra/cli report` turns a local Enforra JSONL audit log into a readable summary.

It reads the audit file from disk, summarizes what agents attempted, which tools were evaluated, what decisions were returned, and which policies matched when that field is present. It does not send data anywhere and does not require Enforra Cloud.

Audit reports are useful for local development, PR evidence, and design partner evaluation. They are not compliance reports and do not replace hosted dashboards, centralized audit retention, or approval workflows.

## Default Report

By default, the command reads `.enforra/audit.jsonl` and prints text:

```bash
npx @enforra/cli report
```

Use a custom audit path:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl
```

## Output Formats

Text is the default format:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl
```

JSON output is intended for scripts and local automation:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl --format json
```

Markdown output is suitable for pasting into an issue, PR, or security review:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl --format markdown
npx @enforra/cli report --audit .enforra/audit.jsonl --format csv > report.csv
```

CSV output has one line for each event, under the header `timestamp,agent,tool,decision,observedDecision,matchedPolicyId,status,reason`. A missing value is an empty cell. A cell with a comma, a quote or a line break is put in quotes. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a `'` in front, so that a spreadsheet does not run it as a formula. The filters below work with CSV too.

## Calls and Events

A tool call that runs writes two events: one before the tool runs, and one afterwards. A call that is blocked or waits for approval writes one. The report counts calls. Only `Total events` counts the lines of the log.

`Top rules` says which rules decided, and how many calls no rule knew. So you see which rule asks a person most often, and whether a rule is missing:

```text
Top rules:
allow-small-refunds: 41
approve-medium-refunds: 7
no rule, the default decided: 3
```

In JSON, `calls` has these numbers. There, `calls.rules` has the rules, and `calls.withoutRule` the calls without one. `summary`, `agents`, `tools` and `decisions` count events.

## Observe Mode

In observe mode, nothing is stopped, so the decision of every call is `allow` or `log_only`. The report also says what enforcing would have done:

```text
Total calls: 2
Allowed: 2
Blocked: 0
Would have been blocked: 1
```

Below, it lists the calls that ran only because of observe mode.

## Filters

Filter by decision. This also finds the calls of observe mode that would have got this decision:

```bash
npx @enforra/cli report --decision block
```

Other filters:

```bash
npx @enforra/cli report --agent coding-agent
npx @enforra/cli report --tool terminal.run
npx @enforra/cli report --since 2026-06-12T10:30:00Z
npx @enforra/cli report --since 24h
npx @enforra/cli report --since 2026-06-12T10:00:00Z --until 2026-06-12T11:00:00Z
npx @enforra/cli report --since 7d --until 1d
```

Supported decisions are `allow`, `block`, `require_approval`, and `log_only`. `--since` takes an ISO date such as `2026-06-12`, a timestamp as above, or a relative duration: a whole number with `m`, `h` or `d` (for example `30m`, `24h` or `7d`), counted back from now. `--until` takes the same forms and ends the window: events after it are left out. A date without a time means the whole day in UTC, so `--since 2026-06-12 --until 2026-06-12` shows one day. An event without a valid time is left out when you use `--since` or `--until`, and an `--until` before `--since` is an error.

If a field is absent from an audit event, the report handles it gracefully. For example, Node audit events use `tool` and `matchedPolicyId`, while Python audit events use `tool_name` and `matched_policy_id`.

## Replay with Another Policy

Before you change a rule, `replay` says which calls of the log it would have hit:

```bash
npx @enforra/cli replay --policy new-policy.yaml --audit .enforra/audit.jsonl
```

```text
Calls in the log: 5
Decided the same: 3

Decided differently:
  2  stripe.refund  allow -> require_approval  ask-for-other-refunds
```

Each line has the number of calls, the tool, the old decision, the new one, and the rule that makes it. `(no rule fits)` stands for the default decision of the policy. No tool runs, and nothing is written. Logs from Node.js and from Python both work.

- **Hidden values:** the log hides passwords and keys. When the decision depends on such a value, the call is counted as `Not certain`.
- **Observe mode:** what counts is what the policy itself says, for the old policy and for the new one, and not that everything was allowed to run.
- **Amounts from Python:** an amount of the type `Decimal` is a text in the log. `gt`, `gte`, `lt` and `lte` do not fit a text, so such a rule does not match in the replay, even if it did match the real call.
- **Other lines:** a line that is no event, or that has no agent, tool, decision or arguments, is left out.

## Safety

The report only includes safe event fields:

- `timestamp`
- `agent`
- `tool`
- `decision`, and in observe mode the decision that enforcing would have made
- matched policy ID when present
- `reason` when present
- `status` when present

It does not print raw arguments. Existing audit redaction is preserved, and report text fields are defensively redacted for common token and secret patterns.

Malformed JSONL lines are skipped and counted in the report. If the audit file does not exist, the command prints a clear error and exits nonzero.
