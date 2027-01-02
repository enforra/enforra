# Architecture

Enforra OSS is a local runtime core for governing AI agent tool calls.

The customer application owns the agent, the tools, and the actual execution callback. Enforra evaluates local policy before that callback runs and returns a typed result.

## Packages

- `@enforra/policy-core`: loads, validates, and evaluates YAML policy files.
- `@enforra/sdk-node`: wraps tool calls with policy evaluation and audit logging.
- `@enforra/local-audit`: writes redacted local JSONL audit events.
- `@enforra/mcp`: puts the same check around the tools of an MCP server.
- `@enforra/cli`: starts a project, tests policies, reads the audit log and compares tools.
- `@enforra/policy-simulator`: runs the test cases of a policy. The CLI uses it.
- `@enforra/command-guard`: says what a shell command does, and how risky it is.
- `@enforra/model-switch`: a tool of its own, without any policy. It plays saved runs of an n8n agent with another model and shows what is different.
- `@enforra/drift-core`: notices when the tools of an agent have changed.
- `enforra` for Python: does what `@enforra/sdk-node` does, without Node.js.

## Execution Flow

1. The application creates a client with a policy file path.
2. The application calls `enforceToolCall` with `agent`, `tool`, `args`, optional `context`, and `execute`.
3. The policy engine returns `allow`, `block`, `require_approval`, or `log_only`.
4. The SDK only calls `execute` for `allow` and `log_only`.
5. Audit events are written locally with redacted args, context, and error messages.

## Boundaries

The OSS runtime performs no network calls, remote tool execution, telemetry, analytics, database writes, or hidden background work.
