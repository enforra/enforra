# Enforra CLI

The Enforra CLI helps developers try the OSS SDK quickly from a local project. It can create starter policy files, run policy tests, summarize and verify local audit logs, detect changed tools, and check basic local setup.

No telemetry, network calls, hosted API, dashboard, auth, billing, or cloud features are included.

## Use

```bash
npx @enforra/cli init
npx @enforra/cli test
```

To use the same version everywhere, also in CI, make it a part of your project. The commands stay the same:

```bash
npm install -D @enforra/cli
```

## Commands

```bash
npx @enforra/cli init
npx @enforra/cli test
npx @enforra/cli explain --agent support-agent --tool stripe.refund --args '{"amount":20}'
npx @enforra/cli report
npx @enforra/cli replay --policy new-policy.yaml
npx @enforra/cli audit verify
npx @enforra/cli drift baseline --tools tools.json
npx @enforra/cli drift check --tools tools.json
npx @enforra/cli doctor
npx @enforra/cli lint
```

`help` and `--help` list the commands and options. A typo such as `reprot` suggests `report` on stderr and exits with status 1. The CLI never runs the suggested command automatically. Separate an option from its value with a space, as in `test --policy a.yaml`.

`init` creates:

```text
policies/enforra.yaml
policies/enforra.cases.yaml
```

`lint` checks `policies/enforra.yaml` for duplicate rule IDs and rules that an earlier rule always covers. To check another file, run:

```bash
npx @enforra/cli lint --policy policies/starter/support-agent.yaml --json
```

With `--json`, `lint` prints one object with `file` and `findings`. Each finding has a `kind` (`duplicate` or `shadowed`) and a rule `id`. A shadowed rule also has `by`, the ID of the earlier rule that covers it.

It exits with 0 if it finds no issues and 1 for a warning or a file error. See the [policy language guide](https://github.com/enforra/enforra/blob/main/docs/policy-language.md) for the limits of this check.

`test` defaults to those files, and also supports:

```bash
npx @enforra/cli test --policy policies/support-agent.yaml --cases policies/support-agent.cases.yaml
npx @enforra/cli test --trace
npx @enforra/cli test --json
npx @enforra/cli test --junit report.xml
```

`--junit <file>` writes one JUnit XML test case per policy case, including failures. It keeps the usual console output and works with `--json` and `--trace`.

`explain` shows the decision and the rules tried for one call. It requires `--agent` and `--tool`. The policy defaults to `policies/enforra.yaml`. Pass JSON objects to `--args` and `--context` or omit them for empty objects. The command runs no tool, writes no audit log and exits with 0 even for a block. See the [decision trace guide](https://github.com/enforra/enforra/blob/main/docs/decision-trace.md) for an example.

For a machine-readable explanation, run:

```bash
npx @enforra/cli explain --policy policies/starter/support-agent.yaml --agent support-agent --tool stripe.refund --args '{"amount":20}' --json
```

The object includes `decision`, `matchedPolicyId` (`null` for the default) and `policies` in evaluation order with their checks. In observe mode, `observedDecision` shows what enforcement would decide. Checks use the same redaction as the text output. Missing values are omitted and overflowing numbers appear as `"Infinity"` or `"-Infinity"`.

Both commands keep errors on stderr. A lint finding still produces JSON on stdout and exits with 1.

To test every policy directly in a folder, run:

```bash
npx @enforra/cli test --folder policies
npx @enforra/cli test --folder policies --junit report.xml
```

The CLI pairs `email.yaml` with `email.cases.yaml` and `policy.yaml` with `policy-cases.yaml`. It also accepts `.yml` and skips subfolders. Missing or ambiguous pairs fail the run. The only option you can combine with `--folder` is `--junit`. It writes one report with a separate suite for each policy.

`audit verify` says whether a log was changed afterwards. It needs a log with a [hash chain](https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md) (`auditIntegrity: "hash_chain"`), which is off by default. It checks `.enforra/audit.jsonl`, or another file with `--path`, and `--json` prints one JSON object to stdout.

```bash
npx @enforra/cli audit verify --json
npx @enforra/cli audit verify --path logs/audit.jsonl --json
```

The exit code is 0 for a valid log, and 1 when the log is not valid, is missing, is empty or has no hash chain.

`report` reads local JSONL audit logs and prints text, JSON, or markdown summaries:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl
npx @enforra/cli report --audit .enforra/audit.jsonl --format json
npx @enforra/cli report --audit .enforra/audit.jsonl --format markdown
npx @enforra/cli report --decision block
```

`replay` decides the calls of an audit log again, with another policy. So you see whom a changed rule hits before you use it. No tool runs, and nothing is written.

```bash
npx @enforra/cli replay --policy new-policy.yaml --audit .enforra/audit.jsonl
```

```text
Calls in the log: 5
Decided the same: 3

Decided differently:
  2  stripe.refund  allow -> require_approval  ask-for-other-refunds
```

`--policy` is required, and `--audit` is `.enforra/audit.jsonl` by default. The exit code is 0, also when calls are decided differently, and 1 without a policy or a log. [What it cannot know](https://github.com/enforra/enforra/blob/main/docs/audit-reporting.md#replay-with-another-policy).

More: [audit reports](https://github.com/enforra/enforra/blob/main/docs/audit-reporting.md), [tool drift](https://github.com/enforra/enforra/blob/main/docs/tool-drift.md) and [policies](https://github.com/enforra/enforra/blob/main/docs/policy-language.md).
