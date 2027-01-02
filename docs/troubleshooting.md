# Troubleshooting

## `no matching policy; default decision block`

Run this command from the folder where you ran `npx @enforra/cli init`.

```bash
npx @enforra/cli test --trace
```

Use a [test case](policy-testing.md) that expects the call to be allowed. The trace shows which checks failed. For example, `args.amount lt 50: failed (actual "20")` means the amount was text. Send the number `20`. Check the exact tool and agent names and any `context` fields the application must supply.

## A call runs even though a rule should block it

Check the audit entry. If you see `"observed_decision":"block"` and `"effective_decision":"allow"`, check for `mode: observe`. Set `mode: enforce` when you want the policy to stop calls.

Otherwise, check `matchedPolicyId`. A broad allow rule may have matched first. [Rules with a priority](policy-language.md) run first, lowest number first. Ties and rules without a priority follow file order.

## The policy file `has mistakes`

Start at the field named in the error. For example, `policies[0]` means the first rule.

| Message                                       | What to change                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `patterns are not supported`                  | Replace a partial match like `stripe.*` with the exact tool name.                                       |
| `field must start with "args." or "context."` | Use `args.amount` for a tool argument or `context.environment` for a value supplied by the application. |
| `operator lt needs a number without quotes`   | Change `value: "50"` to `value: 50`.                                                                    |
| `write true, or put "yes" in quotes`          | Write `true` for a boolean or `"yes"` for text.                                                         |
| `Unrecognized key`                            | Check the spelling and indentation against the [policy language](policy-language.md).                   |

## `this call names none` or `agent must be provided`

Set `agent` to the name used in the rule. In [Node.js](sdk-reference.md), set it in `createEnforraClient` or `enforceToolCall`. In [Python](sdk-reference-python.md), set it on `EnforraClient` or pass it to `run_tool`.

## `but the tool did not run, because the audit log could not be written`

Check that the application can write to the log file and its folder. If you just enabled [hash chaining](audit-integrity.md), keep the old plain log and point `auditPath` at a new file. The Node.js SDK records the decision before it calls the tool. A failed first write leaves `executed` false.

## Node.js returns `executed: true` and `ok: false`

Check the outcome before retrying. The handler ran and may already have changed something.

- If `auditFailed` is absent, check `error` for the tool failure.
- If `auditFailed` is true, the final log write failed. The tool may have succeeded or thrown an error. Check the result and the system it changed. If the tool succeeded, fix the log and **do not run the tool again**.

## `run_tool does not wait for async functions`

Use `await client.arun_tool(...)` inside an async function. With an async handler, `run_tool` returns a coroutine in `result.result` without waiting for it. See the [Python SDK example](sdk-reference-python.md).

## `Audit log not found`

Run the command from the application's working folder or give it the path to the log. The default `.enforra/audit.jsonl` is relative to the current folder. These examples use a file named `audit.jsonl` in the current folder.

```bash
npx @enforra/cli report --audit audit.jsonl
npx @enforra/cli audit verify --path audit.jsonl
```

Use `report` to read the log and `audit verify` to check a hash chain.

## `drift check` reports changes but the build passes

`Note: without --risk-profile, findings have no severity, and --fail-on never fails.`

Pass `--risk-profile` with the path to your [risk profile](tool-drift.md). With the default `--fail-on medium`, a finding must be medium or high severity to fail the build.
