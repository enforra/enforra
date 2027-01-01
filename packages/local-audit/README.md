# @enforra/local-audit

Local JSONL audit logging with recursive redaction for Enforra.

## Usage

```ts
import { createLocalAuditLogger, verifyAuditLog } from "@enforra/local-audit";

const logger = createLocalAuditLogger(".enforra/audit.jsonl", {
  integrity: "hash_chain"
});

await logger.append({
  agent: "support-agent",
  tool: "stripe.refund",
  decision: "allow",
  status: "executed",
  args: { amount: 20 }
});

const { valid, eventsChecked } = await verifyAuditLog(".enforra/audit.jsonl");
console.log(valid, eventsChecked); // true 1
```

Hash-chain integrity is optional. Without it, `verifyAuditLog` cannot say whether a log was changed, and `valid` is `false`.
