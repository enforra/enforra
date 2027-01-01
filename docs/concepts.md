# Concepts

## Tool call

A tool call is an attempted action by an agent. It has an `agent`, `tool`, `args`, optional `context`, and an `execute` callback owned by the application.

## Policy

In this open source runtime, policies are provided as local YAML files so developers can inspect and run the enforcement logic without a hosted service. Policies are evaluated in order. The first matching rule wins.

## Enforcement

The SDK evaluates policy before running `execute`. It only runs the callback for `allow` and `log_only`.

For `block` and `require_approval`, the SDK does not run `execute`.

For `allow` and `log_only`, the SDK writes a decision audit event before running `execute`. If that audit write fails, the callback is not run.

```mermaid
flowchart TD
    call["Your agent calls a tool"] --> rules{"Which rule fits first?<br/>None: the default, usually block"}
    rules -->|block| blocked["The tool does not run<br/>Audit log: blocked"]
    rules -->|require_approval| pending["The tool does not run<br/>Audit log: pending_approval"]
    rules -->|"allow or log_only"| before{"Audit log: decision_logged<br/>Could it be written?"}
    before -->|no| unwritten["The tool does not run<br/>auditFailed is true"]
    before -->|yes| run["Your tool runs"]
    run -->|it worked| done["Audit log: executed, or logged for log_only"]
    run -->|it ended with an error| failed["Audit log: failed"]
```

In [observe mode](../README.md#observe-mode), nothing is stopped: `block` and `require_approval` become `allow`.

## Audit

The local audit logger appends JSONL events to `.enforra/audit.jsonl` with redacted args and context. Successful `allow` and `log_only` calls can create more than one audit event: a pre-execution `decision_logged` event and a final `executed` or `logged` event.
