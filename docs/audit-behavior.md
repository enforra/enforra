# Audit Behavior

Enforra OSS writes local JSONL audit events for policy decisions and tool-call outcomes.

## Audit Event Path

By default, audit events are written to:

```text
.enforra/audit.jsonl
```

You can override the path:

```ts
const enforra = await createEnforraClient({
  policyPath: "./policies/starter/support-agent.yaml",
  auditPath: "./tmp/enforra-audit.jsonl"
});
```

The audit directory is created if it does not exist.

Optional hash-chain integrity mode can be enabled with `auditIntegrity: "hash_chain"`. See [audit integrity](audit-integrity.md).

## JSONL Format

Each line is a JSON object.

Fields:

- `id`
- `timestamp`
- `agent`
- `tool`
- `decision`
- `matchedPolicyId`
- `status`
- `argsRedacted`
- `contextRedacted`
- `durationMs`
- `error`
- `integrity` when hash-chain mode is enabled
- `enforcement_mode`: `enforce` or `observe`
- `observed_decision`: what the policy says
- `effective_decision`: what really happens. In observe mode, this is `allow` where the policy says `block` or `require_approval`.
- `shadow` and `observe_mode`: `true` in observe mode

The Python SDK writes the same with other names: `tool_name`, `matched_policy_id`, `args_redacted`, `context_redacted` and `duration_ms`. It also writes the `reason`, and has no `id`. `npx @enforra/cli report` reads both.

Example:

```json
{
  "id": "evt_...",
  "timestamp": "2026-05-13T20:00:00.000Z",
  "agent": "support-agent",
  "tool": "stripe.refund",
  "decision": "require_approval",
  "matchedPolicyId": "approve-medium-refunds",
  "status": "pending_approval",
  "argsRedacted": { "customerId": "cus_123", "amount": 250 },
  "contextRedacted": { "environment": "production" },
  "durationMs": 1
}
```

## Statuses

- `decision_logged`: policy allowed execution and the pre-execution audit event was written.
- `executed`: callback executed after an `allow` decision.
- `logged`: callback executed after a `log_only` decision.
- `blocked`: callback did not execute because policy returned `block`.
- `pending_approval`: callback did not execute because policy returned `require_approval`.
- `failed`: callback was entered and threw an error.

## Redaction

Audit logging redacts common secret fields recursively in `args` and `context`.

Examples of redacted key patterns include:

- `password`
- `token`
- `accessToken`
- `access_token`
- `refreshToken`
- `refresh_token`
- `apiKey`
- `api_key`
- `apikey`
- `secret`
- `clientSecret`
- `client_secret`
- `authorization`
- `cookie`
- `setCookie`
- `set_cookie`
- `privateKey`
- `private_key`
- `passwd`
- `pwd`
- `passphrase`
- `credentials`

A field counts when its name contains one of these words, whatever its capital letters and its `-`, `_` or spaces. So `X-Api-Key` is hidden, and `max_tokens` as well.

Texts that look like a secret are hidden in every field: long bearer tokens, keys that begin like those of OpenAI, Anthropic, Stripe, GitHub, GitLab, Slack, AWS, Google, npm, PyPI, Hugging Face, SendGrid, Shopify, DigitalOcean, Databricks, Notion, Linear, Perplexity, Grafana or Vault, the webhook addresses of Slack, private keys, and the password in a web address. Other secrets inside of a longer text are not found. Keep them out of tool arguments.

Redacted values are written as:

```text
[REDACTED]
```

Error messages written to audit logs are also redacted. Whatever follows a name such as `password=`, `token:`, `"api_key":` or `AWS_SECRET_ACCESS_KEY=` is hidden, up to the next space or the closing quote. So are cookies, bearer tokens, and `sk-` or `sk_` style keys of any length.

The original `Error` object is preserved in the SDK result returned to the caller. Redaction applies to audit output only.

The Node and the Python package hide the same fields and texts.

## Values That JSON Does Not Know

Dates and web addresses are written as texts, maps as objects, sets as lists, and large integers as texts. Bytes become `[12 bytes]`, an object that contains itself becomes `[Circular]`, and nothing is written deeper than 100 levels. In Python, `Decimal` and `UUID` are written as texts, dataclasses as objects, and an object of any other class as its name, such as `[Customer]`.

## Pre-Execution Audit Behavior

For `allow` and `log_only`, Enforra writes a `decision_logged` event before calling `execute`.

If that pre-execution audit write fails, the callback is not executed and the SDK returns `auditFailed: true`.

This creates local evidence that policy allowed execution before the side effect occurred.

## Audit Failure Behavior

For `block` and `require_approval`:

- the callback is not executed
- if audit logging fails, the result includes `auditFailed: true`

For `allow` and `log_only` before execution:

- if `decision_logged` fails, the callback is not executed
- the result includes `auditFailed: true`

For `allow` and `log_only` after successful execution:

- if the final audit write fails, the callback has already executed
- the result includes `executed: true`
- the result includes callback `data`
- the result includes `auditFailed: true`

For execution failure:

- the original execution error is returned to the caller
- Enforra attempts to write a `failed` audit event
- if that audit write also fails, the original execution error is still preserved and the result includes `auditFailed: true`

In Python, the field is called `audit_failed`. The callback result is in `result`.

## Current Limitation

Default local audit logs are redacted but do not include integrity metadata.

The OSS runtime includes an optional local hash-chain mode that can detect modified or reordered events, and deleted ones between others, when the log is verified later. It is tamper-evident, not tamper-proof: a local attacker with filesystem access can rewrite the whole file.

The current OSS runtime does not implement:

- HMAC signatures
- append-only storage guarantees
- hosted retention
- log shipping

Redaction and integrity solve different problems. Redaction avoids writing common sensitive values to audit logs. Integrity metadata helps detect later changes to the log.
