# Test vectors

The Node packages and the Python package have to decide the same and hide the same. These files say what that is, and the tests of both read them:

- `policy-language.json`: a policy, a call, and what has to come out. `refused` means that the policy must not load.
- `redaction.json`: which fields and texts the audit log hides.

Whoever changes the policy language or the redaction adds a case here first.
