# Audit Integrity

Enforra can optionally add hash-chain integrity metadata to local JSONL audit logs.

This mode is tamper-evident, not tamper-proof. A local attacker with filesystem access can rewrite the whole audit file. Hash-chain verification helps detect modified or reordered events, and deleted ones between others, when the log is verified later.

## Enable Hash-Chain Mode

Hash-chain mode is off by default.

```ts
import { createEnforraClient } from "@enforra/sdk-node";

const enforra = await createEnforraClient({
  policyPath: "./policies/starter/support-agent.yaml",
  auditPath: ".enforra/audit.jsonl",
  auditIntegrity: "hash_chain"
});
```

Start with a new log file. When the log already has events without a hash, Enforra does not add to it, and no tool runs: the result has `auditFailed`.

The default remains:

```ts
const enforra = await createEnforraClient({
  policyPath: "./policies/starter/support-agent.yaml",
  auditPath: ".enforra/audit.jsonl",
  auditIntegrity: "none"
});
```

## Event Metadata

When enabled, each audit event includes:

```json
{
  "integrity": {
    "algorithm": "sha256",
    "version": 2,
    "previousHash": null,
    "hash": "..."
  }
}
```

The first event has `previousHash: null`. Later events store the hash of the previous event.

Hashes are computed over a stable representation of the event plus the previous hash. The field `integrity.hash` itself is excluded from its own hash calculation.

Logs without `version` were written before version 2. There, every field called `hash` was left out of the calculation, also in the arguments. They still verify.

Tool calls that run at the same time in one process are written one after the other. Give every process a log file of its own: two processes that write to the same file break the chain.

## Verify a Log

Run the CLI from your application root to check `.enforra/audit.jsonl`. Add `--json` to read the result in a script.

```bash
npx @enforra/cli audit verify
npx @enforra/cli audit verify --json
```

Both commands exit with 0 for a valid log and 1 for an invalid, empty or missing log. With `--json`, read the single object on stdout even when the exit code is 1. For example, a missing log produces:

```json
{ "valid": false, "eventsChecked": 0, "reason": "Audit log not found" }
```

In Node.js, use `verifyAuditLog` from `@enforra/local-audit`:

```ts
import { verifyAuditLog } from "@enforra/local-audit";

const result = await verifyAuditLog(".enforra/audit.jsonl");

if (!result.valid) {
  console.error(result.firstInvalidLine, result.reason);
}
```

Result shape:

```ts
type AuditVerificationResult = {
  valid: boolean;
  eventsChecked: number;
  firstInvalidLine?: number;
  reason?: string;
};
```

## What Verification Detects

Verification detects:

- modified event content
- modified `previousHash`
- broken chain order
- invalid JSON lines
- missing integrity metadata in logs being verified as hash-chain logs

## What It Does Not Protect Against

Hash-chain mode does not provide:

- tamper-proof storage
- append-only filesystem guarantees
- HMAC signatures or secret-backed authenticity
- hosted retention
- log shipping
- protection if an attacker rewrites the entire file and all hashes
- a sign that events are missing at the end of the file: what is left is still a whole chain

Use normal filesystem permissions and your own log retention system when stronger guarantees are required.

## Redaction vs Integrity

Redaction and integrity are separate controls.

Redaction avoids writing common sensitive values from `args`, `context`, and audit error messages.

Integrity metadata helps detect later changes to the local audit log. It does not remove sensitive data and does not replace redaction.

## Demo

```bash
pnpm demo:audit-integrity
```

The demo writes a hash-chain audit log and verifies it locally. It makes no external API calls.
