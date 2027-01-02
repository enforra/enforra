# Enforra

[![CI](https://github.com/enforra/enforra/actions/workflows/ci.yml/badge.svg)](https://github.com/enforra/enforra/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Enforra checks the tool calls of your AI agent before they run: your rules allow a call, block it, or ask for a person's approval first.

<p><img src="docs/assets/refund-approval.gif" width="570" alt="A terminal. The AI agent wants to refund $20: Enforra allows it, and $20 is refunded. Then the agent wants to refund $5,000: Enforra stops it and asks whether to approve. The person answers no, and nothing is refunded."></p>

Start this demo with one command. You need Node.js 20 or newer, and no API key or account:

```bash
git clone https://github.com/enforra/enforra &&
  cd enforra/examples/quickstart/refund-approval &&
  npm install && node demo.js
```

## Changing the model of an n8n agent?

OpenAI switches off `gpt-4o` and `gpt-4.1` in its API on January 14, 2027. [**model-switch**](packages/model-switch/README.md) plays the last runs of your agent again with the new model, and shows what it does differently. No real tool is called, and you need no account.

## Works with

Each example runs without an API key:

| Framework         | Language | Example                                                                                        |
| :---------------- | :------- | :--------------------------------------------------------------------------------------------- |
| LangGraph         | Python   | [Guardrails for LangGraph tools](examples/integrations/langgraph-python/README.md)             |
| LangGraph.js      | Node.js  | [Guardrails for LangGraph.js tools](examples/integrations/langgraph-node/README.md)            |
| OpenAI Agents SDK | Python   | [Guardrails for OpenAI Agents SDK tools](examples/integrations/openai-agents-python/README.md) |
| OpenAI Agents SDK | Node.js  | [Guardrails for OpenAI Agents SDK tools](examples/integrations/openai-agents-node/README.md)   |
| CrewAI            | Python   | [Guardrails for CrewAI tools](examples/integrations/crewai-python/README.md)                   |
| LlamaIndex        | Python   | [Guardrails for LlamaIndex tools](examples/integrations/llamaindex-python/README.md)           |
| Haystack          | Python   | [Guardrails for Haystack tools](examples/integrations/haystack-python/README.md)               |
| Agno              | Python   | [Guardrails for Agno tools](examples/integrations/agno-python/README.md)                       |
| Google ADK        | Python   | [Guardrails for Google ADK tools](examples/integrations/google-adk-python/README.md)           |
| smolagents        | Python   | [Guardrails for smolagents tools](examples/integrations/smolagents-python/README.md)           |
| MCP               | Python   | [Guardrails for MCP tools](examples/integrations/mcp-python/README.md)                         |
| MCP               | Node.js  | [Guardrails for MCP tools](examples/integrations/mcp-node/README.md)                           |
| Vercel AI SDK     | Node.js  | [Guardrails for Vercel AI SDK tools](examples/integrations/vercel-ai-sdk-node/README.md)       |
| AutoGen           | Python   | [Guardrails for AutoGen tools](examples/integrations/autogen-python/README.md), only a pattern |

Your framework is not here? The check goes around any function: see [How it works](#how-it-works) for Node.js, and the [Python SDK](packages/sdk-python/README.md).

## How it works

System prompts are not a security boundary. When an AI agent can issue refunds, run commands, send emails, or export data, the control point should sit before the tool action executes.

**Enforra is local-first runtime policy enforcement before AI agent tool execution.** It is a lightweight SDK that evaluates local policies before application-owned tool callbacks run, returning one of four decisions: `allow`, `block`, `require_approval`, or `log_only`.

The open-source runtime in this repository runs locally by default. It makes policy decisions before application-owned tool callbacks execute, does not require Enforra Cloud, and does not send hosted telemetry by default.

Write down what your agent may do:

```yaml
# policy.yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: lte
        value: 50
    decision: allow

  - id: approve-other-refunds
    match:
      tool: stripe.refund
    decision: require_approval
```

Then ask Enforra before every tool call. Save this as `index.mjs` and start it with `node index.mjs`:

```ts
import { createEnforraClient } from "@enforra/sdk-node";

const enforra = await createEnforraClient({
  policyPath: "./policy.yaml",
  auditPath: ".enforra/audit.jsonl"
});

const result = await enforra.enforceToolCall({
  agent: "support-agent",
  tool: "stripe.refund",
  args: {
    customerId: "cus_123",
    amount: 250
  },
  context: {
    environment: "production"
  },
  execute: async () => {
    return { refundId: "ref_123", status: "created" };
  }
});

// execute only runs when policy returns allow or log_only.
console.log(result.decision);
// "require_approval"
```

## OSS runtime and Enforra Cloud

This repository contains the open-source local runtime core for Enforra.

The OSS runtime is designed to work without a hosted service. It loads local policies, evaluates tool calls before execution, and writes local audit logs.

Enforra Cloud is separate and optional. It is intended for team workflows such as hosted dashboards, centralized audit retention, approval workflows, rollout controls, analytics, and organization-level management.

Do you want it? The [plugins](plugins/README.md) connect Claude Code, LangChain, CrewAI and OpenAI agents to an Enforra Cloud account, with one or two lines. There is one for [Grok Bot](plugins/grok-bot/README.md) too. They are the only part of this repository that calls a hosted service.

## Install

### Node.js SDK

```bash
npm install @enforra/sdk-node
```

The package is an ES module: use `import`. From Node.js 20.19 on, `require()` works too.

### MCP (Model Context Protocol) Integration

```bash
npm install @enforra/mcp
```

### Python SDK

```bash
pip install enforra
```

You need Python 3.10 or newer. The Python that comes with macOS is older.

_(For local SDK development / contributors)_:

```bash
cd packages/sdk-python
python3 -m pip install -e ".[dev]"
```

## What you can do today

- **Enforce Agent Tool Calls**: Intercept and authorize tool calls with `allow`, `block`, `require_approval`, or `log_only` decisions based on local YAML policies.
- **Run in Observe Mode**: Shadow policy decisions (evaluating policies and logging results) without blocking tool callbacks or requiring approval.
- **Wrap MCP-Style Tool Handlers**: Guard local Model Context Protocol tool execution paths easily using `@enforra/mcp`.
- **Integrate in Node.js Applications**: Use the library directly in Node.js via `@enforra/sdk-node`.
- **Integrate in Python Applications**: Use the library directly in Python via `pip install enforra`.
- **Log Local JSONL Audit Evidence**: Automatically generate local, structured audit trails (with optional hash-chain integrity verification) to document agent decisions without cloud telemetry.

## Runtime positioning

Most agent security failures happen when an agent moves from text to action.

Enforra gives developers a small enforcement point before that action runs.

The agent can ask to call a tool. Enforra decides whether the call is allowed, blocked, approval required, or log only. The caller executes only when the decision allows it. Every decision can be written to local audit.

## Use case packs

Enforra includes use case packs for common agent risks:

- [Coding agent safety](docs/use-cases/coding-agent-safety.md)
- [Support agent refunds and customer changes](docs/use-cases/support-agent-safety.md)
- [MCP production tool guarding](docs/use-cases/mcp-production-guard.md)
- [Database write controls](docs/use-cases/database-write-guard.md)

Each pack shows a runnable example, sample policy, and local audit record. See the full index in [docs/examples.md](docs/examples.md). Copy-ready policies are in [policy-packs/](policy-packs/).

Enforra does not execute tools itself. Your application owns execution. Enforra evaluates policy before the tool handler runs and returns `allow`, `block`, `require_approval`, or `log_only`. In the OSS runtime, `require_approval` means your application must pause and handle approval locally; it is not a hosted approval workflow.

## Integrations

The table [above](#works-with) leads to an example for each framework, and [docs/integrations.md](docs/integrations.md) to a guide. These are integration examples and patterns, not hosted proxies or certified framework partnerships.

For MCP-style tool handlers with more tools and rules, see [docs/mcp-examples.md](docs/mcp-examples.md).

## What this OSS runtime is not

- **Not a hosted proxy by itself**: Enforra does not sit between your agent and external APIs as a proxy server.
- **Not a full MCP gateway**: It is not a gateway, authentication layer, or transport manager for MCP client-server communication.
- **Not an identity provider**: Enforra does not handle user authentication, OAuth, SSO, or enterprise RBAC.
- **Not the hosted Enforra Cloud dashboard**: The OSS runtime is not the hosted Enforra Cloud product. Cloud dashboards, centralized audit retention, approvals, rollout controls, and organization management belong in Enforra Cloud, not this local runtime package.

## What is Enforra?

This open source repository contains the local runtime core for Enforra. It evaluates policy before a tool callback runs and returns one of four decisions: `allow`, `block`, `require_approval`, or `log_only`.

Enforra is designed for teams that need control over agent actions, not just agent outputs. It lets developers define which tool calls are allowed, blocked, logged, or marked as requiring approval before the application callback runs.

The customer application owns actual tool execution. The Enforra runtime does not execute tools remotely, does not require your secrets, and does not call a hosted API.

## Why runtime control?

Agent instructions are useful, but they are not a security boundary. Runtime control gives developers a typed enforcement point immediately before side effects happen.

## Why not just use a system prompt?

System prompts can guide behavior, but enforcement should happen at the point where an agent action becomes a real side effect.

Enforra evaluates policy immediately before the tool callback runs, so manipulated or unexpected agent behavior can still be blocked, marked as requiring approval, or logged before side effects happen.

## Prerequisites

- Node.js 20 or newer
- pnpm 9: `npm install -g pnpm@9`

## Quickstart

```bash
git clone https://github.com/enforra/enforra.git
cd enforra
pnpm install
pnpm build
pnpm test
pnpm policy:test:all
pnpm demo:all
pnpm benchmark:all
```

`pnpm demo:cross-framework` compares three frameworks and also needs Python. [Its README](examples/demos/cross-framework-governance/README.md) says what to install.

## Develop from source

This repository is a pnpm monorepo. To work on packages from source:

```bash
pnpm install
```

## CLI

Use the Enforra CLI to create starter policies and run policy tests locally.

```bash
npx @enforra/cli init
npx @enforra/cli test
```

The CLI creates a starter policy and test cases so you can validate decisions before wiring Enforra into your agent tools.

## Run the demos

```bash
pnpm demo:refund-approval
pnpm demo:support-refund
pnpm demo:openai-style
pnpm demo:mcp-style
pnpm demo:approval-evidence
pnpm demo:audit-integrity
pnpm demo:mcp-guard
pnpm demo:db-unsafe
pnpm demo:db-enforra
pnpm demo:all
```

The support refund demo runs three fake refund calls: a small allowed refund, a medium refund requiring approval, and a large blocked refund.

```text
Enforra support refund demo

Tool call: stripe.refund
Agent: support-agent
Amount: 20
Decision: allow
Executed: yes

Tool call: stripe.refund
Agent: support-agent
Amount: 250
Decision: require_approval
Executed: no
Reason: matched policy approve-medium-refunds

Tool call: stripe.refund
Agent: support-agent
Amount: 1000
Decision: block
Executed: no
Reason: matched policy block-large-refunds

Audit log written to .enforra/audit.jsonl
```

## Examples

Start with:

- `examples/quickstart/refund-approval` for the demo at the top of this page
- `examples/quickstart/support-refund-node` for three refunds that are allowed, need approval, and are blocked
- `examples/quickstart/support-refund-python` for Python SDK usage
- `examples/mcp/mcp-tool-guard` for MCP-style tool protection
- `examples/integrations` for the frameworks in the table above

See [examples/README.md](examples/README.md) for the full examples guide.

## Starter templates

Use `templates/` if you want a copyable starting point for your own project.

- Node agent
- Python agent
- MCP-style server
- LangGraph agent
- Vercel AI SDK agent

See [templates/README.md](templates/README.md).

## Basic usage

Call `enforceToolCall` with `agent`, `tool`, `args`, optional `context`, and an `execute` callback. Enforra only calls `execute` when the decision is `allow` or `log_only`.

## Test policies before runtime

Policy tests simulate tool-call inputs against local YAML policy files without executing callbacks.

```bash
pnpm policy:test:all
```

Use policy tests in local development and CI to catch policy regressions before agent tool calls create side effects.

## Decision trace

Enforra can explain why a policy decision happened. This helps developers debug policies before runtime and produce clearer evidence for blocked or approval-required actions.

See [docs/decision-trace.md](docs/decision-trace.md).

## Policy example

Starter YAML policies live in `policies/starter` as examples. They are not required runtime configuration. In a real application, pass `createEnforraClient` the path to your own YAML policy file. The SDK is not hardcoded to the starter policies.

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    match:
      agent: support-agent
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: lte
        value: 50
    decision: allow
```

## Coding-agent policy example

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: block-env-file-access
    match:
      tool: filesystem.read
    conditions:
      - field: args.path
        operator: contains
        value: ".env"
    decision: block

  - id: approve-package-install
    match:
      tool: terminal.run
    conditions:
      - field: args.command
        operator: contains
        value: "npm install"
    decision: require_approval
```

Conditions use dot paths rooted at `args` or `context`, such as `args.amount`, `args.recipient`, or `context.environment`. Supported operators are `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `starts_with` and `ends_with` for texts, and `includes` and `not_includes` for lists. Conditions can be written as a flat array where every condition must pass, or grouped with `all` and `any`. Policies can optionally set `priority`; lower numbers evaluate first.

## The four decisions

- `allow`: write a pre-execution decision audit event, execute the callback, and log `executed`.
- `block`: do not execute the callback and log `blocked`.
- `require_approval`: do not execute in the open source local runtime and log `pending_approval`.
- `log_only`: write a pre-execution decision audit event, execute the callback, and log `logged`.

## Observe Mode

Observe mode allows you to shadow policy decisions without blocking tool callbacks or requiring approval. This is useful for testing new policies in production or auditing tool execution patterns.

To enable observe mode, specify `mode: observe` or `observe_only: true` at the root of your policy YAML file:

```yaml
version: 1
mode: observe
defaults:
  decision: block
policies:
  - id: block-large-refunds
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: gt
        value: 500
    decision: block
```

### Behavior in Observe Mode

- **Execution**: The runtime never blocks execution. Callbacks run even if policies match `block` or `require_approval`.
- **Audit Logs**: The logged event includes observe mode details:
  - `enforcement_mode: "observe"`
  - `observed_decision`: the decision dictated by the matching policy (e.g., `block`).
  - `effective_decision`: the actual enforcement outcome (e.g., `allow`).
  - `shadow: true` and `observe_mode: true` flags.

For a step-by-step guide to trying a new policy in observe mode, see [Observe mode](docs/observe-mode.md).

## What gets logged

Audit events are appended to `.enforra/audit.jsonl`. Arguments and context are recursively redacted for common secret fields before they are written. For `allow` and `log_only`, the runtime writes a decision audit event before calling `execute`; if that audit write fails, the callback is not run. Successful executed tool calls can create more than one audit event: a pre-execution `decision_logged` event and a final `executed` or `logged` event.

Optional hash-chain mode can add tamper-evident integrity metadata to local audit logs. Verified later, it shows events that were changed, reordered or taken out from between others. It does not show that events are missing at the end, and it is not tamper-proof.

## Security model

This open source runtime loads policies from local YAML files so developers can inspect and run the enforcement logic without a hosted service. Policy decisions are deterministic for the same policy and tool-call input.

The runtime performs no network calls, telemetry, analytics, database writes, or hidden background work. The customer application owns actual tool execution. Enforra only decides whether the local `execute` callback should run.

This repository is focused on the open-source local runtime. Policy management, team workflows, hosted audit retention, cloud dashboards, and organization-level controls belong in the optional Enforra Cloud product.

## Scope

Enforra focuses on application-level action governance. It is not an MCP proxy, model firewall, kernel sandbox, or prompt-injection detector. It gives developers a local policy boundary around the tools their agents already call.

## What this repository does not include

This repository contains the open-source local runtime core. It does not include the hosted Enforra Cloud application, cloud dashboard, hosted audit retention, team approval workflows, billing, SSO, or organization management.

## What is included

This repository includes:

- policy loading, validation, and evaluation
- Node SDK wrapper for agent tool calls
- Python SDK wrapper for agent tool calls (`pip install enforra`)
- tool drift check with `npx @enforra/cli drift check --tools tools.json`, to spot tools that changed since you approved them ([how it works](docs/tool-drift.md))
- local JSONL audit logging with redaction
- local audit summaries with `npx @enforra/cli report`
- optional hash-chain integrity for local audit logs
- starter policy examples
- policy packs with ready-made rules to copy
- starter project templates to copy
- runnable support, OpenAI-style, MCP-style, MCP tool guard, approval evidence, audit integrity, database guard, and benchmark demos
- tests for policy evaluation, audit redaction, and SDK behavior
- CI for build, test, and lint

## Project structure

```text
packages/policy-core       Policy loading, validation, and evaluation
packages/policy-simulator  Local policy simulation and case runner
packages/sdk-node          Node SDK enforcement wrapper
packages/sdk-python        Python SDK (`pip install enforra`)
packages/cli               CLI for init, policy tests, audit verification, and setup checks
packages/local-audit       Local JSONL audit logging and redaction
packages/mcp               MCP-style tool handler guard
packages/command-guard     Shell-command signal detection, such as package installs
packages/model-switch      What an n8n agent does differently with another model
packages/drift-core        Detection of tools changed since approval
packages/test-vectors      Shared test cases for the Node.js and Python packages
examples/quickstart        Fastest demos for Node and Python
examples/mcp               MCP tool guarding and handler policies
examples/audit             Approval evidence and audit integrity demos
examples/demos             Database safety and raw wrapper patterns
examples/benchmarks        Policy evaluation benchmarks
examples/integrations      LangGraph, Vercel AI SDK, OpenAI, etc.
plugins                    Plugins for Enforra Cloud, Claude Code, Python, Node.js, and Grok Bot
policy-packs               Ready-made policy rules to copy
templates                  Starter projects to copy
policies/starter           Starter policy examples
docs                       Project documentation
packages/*/test            Package tests
```

## Docs

- [Architecture](docs/architecture.md)
- [Scope](docs/scope.md)
- [Threat model](docs/threat-model.md)
- [SDK reference](docs/sdk-reference.md)
- [Python SDK reference](docs/sdk-reference-python.md)
- [Framework integration patterns](docs/integrations.md)
- [Audit behavior](docs/audit-behavior.md)
- [Audit reporting](docs/audit-reporting.md)
- [Audit integrity](docs/audit-integrity.md)
- [Write your first policy](docs/write-your-first-policy.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Policy testing](docs/policy-testing.md)
- [Observe mode](docs/observe-mode.md)
- [Decision trace](docs/decision-trace.md)
- [Benchmarks](docs/benchmarks.md)
- [Policy language](docs/policy-language.md)
- [Policy recipes](docs/policy-recipes.md)
- [MCP Integration](docs/mcp.md)
- [Security model](docs/security-model.md)
- [Limitations](docs/limitations.md)
- [Tool baseline drift detection](docs/tool-drift.md)

## Feedback and Community

We are actively looking for feedback from developers building production AI agents, MCP servers, and agentic workflows.

- Bugs and feature requests: open a [GitHub issue](https://github.com/enforra/enforra/issues).
- Questions and ideas: [GitHub Discussions](https://github.com/enforra/enforra/discussions).
- Would you like to become a design partner? Write to hello@enforra.com.
- Security-sensitive feedback: email security@enforra.com.

## Roadmap

See [docs/roadmap.md](docs/roadmap.md).

## Contributing

If Enforra is useful to you, a star helps other people find it.

Would you like to help? Every [good first issue](https://github.com/enforra/enforra/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) is small and says what to do. [CONTRIBUTING.md](CONTRIBUTING.md) says how to set everything up.

### Contributors

Thank you to everybody who has helped to build Enforra:

<a href="https://github.com/rohitguptap"><img src="https://github.com/rohitguptap.png?size=96" width="48" height="48" alt="rohitguptap" title="rohitguptap"></a>
<a href="https://github.com/Raihana-Hashimi"><img src="https://github.com/Raihana-Hashimi.png?size=96" width="48" height="48" alt="Raihana-Hashimi" title="Raihana-Hashimi"></a>
<a href="https://github.com/Darsh-Nandu"><img src="https://github.com/Darsh-Nandu.png?size=96" width="48" height="48" alt="Darsh-Nandu" title="Darsh-Nandu"></a>
<a href="https://github.com/atharvmantri"><img src="https://github.com/atharvmantri.png?size=96" width="48" height="48" alt="atharvmantri" title="atharvmantri"></a>
<a href="https://github.com/sahilansari0002"><img src="https://github.com/sahilansari0002.png?size=96" width="48" height="48" alt="sahilansari0002" title="sahilansari0002"></a>
<a href="https://github.com/b-Sakthi"><img src="https://github.com/b-Sakthi.png?size=96" width="48" height="48" alt="b-Sakthi" title="b-Sakthi"></a>
<a href="https://github.com/ujjwali2s"><img src="https://github.com/ujjwali2s.png?size=96" width="48" height="48" alt="ujjwali2s" title="ujjwali2s"></a>
<a href="https://github.com/Beehtrix"><img src="https://github.com/Beehtrix.png?size=96" width="48" height="48" alt="Beehtrix" title="Beehtrix"></a>
<a href="https://github.com/sapeya-dev"><img src="https://github.com/sapeya-dev.png?size=96" width="48" height="48" alt="sapeya-dev" title="sapeya-dev"></a>
<a href="https://github.com/Bhargav9t"><img src="https://github.com/Bhargav9t.png?size=96" width="48" height="48" alt="Bhargav9t" title="Bhargav9t"></a>
<a href="https://github.com/rajatkolhapure"><img src="https://github.com/rajatkolhapure.png?size=96" width="48" height="48" alt="rajatkolhapure" title="rajatkolhapure"></a>
<a href="https://github.com/rogal01"><img src="https://github.com/rogal01.png?size=96" width="48" height="48" alt="rogal01" title="rogal01"></a>
<a href="https://github.com/Aishwari2"><img src="https://github.com/Aishwari2.png?size=96" width="48" height="48" alt="Aishwari2" title="Aishwari2"></a>
<a href="https://github.com/Blessing-co"><img src="https://github.com/Blessing-co.png?size=96" width="48" height="48" alt="Blessing-co" title="Blessing-co"></a>
<a href="https://github.com/nawazish2"><img src="https://github.com/nawazish2.png?size=96" width="48" height="48" alt="nawazish2" title="nawazish2"></a>

## License

Apache-2.0.
