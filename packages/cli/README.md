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
npx @enforra/cli report
npx @enforra/cli audit verify
npx @enforra/cli drift baseline --tools tools.json
npx @enforra/cli drift check --tools tools.json
npx @enforra/cli doctor
```

`--help` lists the options. A command refuses every word and every option that it does not know, so it never says "passed" about another file than the one you named.

`init` creates:

```text
policies/enforra.yaml
policies/enforra.cases.yaml
```

`test` defaults to those files, and also supports:

```bash
npx @enforra/cli test --policy policies/support-agent.yaml --cases policies/support-agent.cases.yaml
npx @enforra/cli test --trace
npx @enforra/cli test --json
```

`audit verify` defaults to:

```text
.enforra/audit.jsonl
```

`report` reads local JSONL audit logs and prints text, JSON, or markdown summaries:

```bash
npx @enforra/cli report --audit .enforra/audit.jsonl
npx @enforra/cli report --audit .enforra/audit.jsonl --format json
npx @enforra/cli report --audit .enforra/audit.jsonl --format markdown
npx @enforra/cli report --decision block
```

More: [audit reports](https://github.com/enforra/enforra/blob/main/docs/audit-reporting.md), [tool drift](https://github.com/enforra/enforra/blob/main/docs/tool-drift.md) and [policies](https://github.com/enforra/enforra/blob/main/docs/policy-language.md).
