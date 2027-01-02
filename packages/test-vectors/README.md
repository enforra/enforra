# Test vectors

The Node packages and the Python package have to decide the same and hide the same. These files say what that is, and the tests of both read them:

- `policy-language.json`: a policy, a call, and what has to come out. `refused` means that the policy must not load.
- `redaction.json`: which fields and texts the audit log hides.
- `audit-chain-from-python.jsonl` and `audit-chain-from-node.jsonl`: audit logs with a hash chain, as each side writes them. Both sides have to accept both. Their arguments have the values that JSON looks different for in the two languages, such as `20.0` and `1e-07`. An editor that changes a single character breaks the chain.
- `audit-chain-version-1.jsonl`: a log that `@enforra/local-audit` 0.1.0 wrote, before version 2 of the chain.

Whoever changes the policy language or the redaction adds a case here first.
