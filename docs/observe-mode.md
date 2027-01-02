# Observe mode: try a policy before it stops anything

Nobody likes to switch on a new policy and hope that it does not stop real work. Observe mode is for that first try: every call still runs, and the audit log says what the policy would have stopped. You read the log, repair the rules, and only then let the policy stop calls.

## The difference

Take a policy for refunds. It allows a refund of up to $50, asks a person about a refund over $50 and up to $500, and blocks a refund over $500. The same three refunds come in: $20, $250 and $1,000.

| Refund | Policy enforced                     | Observe mode                                                |
| ------ | ----------------------------------- | ----------------------------------------------------------- |
| $20    | Allowed, the refund runs            | Allowed, the refund runs                                    |
| $250   | Stopped, a person has to approve it | The refund runs, the log says it would have needed approval |
| $1,000 | Blocked, the refund does not run    | The refund runs, the log says it would have been blocked    |

Afterwards, `report` says this for the enforced policy:

```text
Allowed: 1
Blocked: 1
Required approval: 1
```

And this for the same rules in observe mode:

```text
Allowed: 3
Blocked: 0
Required approval: 0
Logged only: 0
Would have been blocked: 1
Would have needed approval: 1
```

Nothing was stopped in observe mode, so all three refunds count as allowed. The last two lines are the ones to read: they say what enforcing the policy would have done.

You can see these numbers yourself with the demos in this repository. The first demo adds to its log every time it runs, so delete the file `.enforra/audit.jsonl` before you start, or your numbers are too large:

```bash
pnpm install
pnpm build
pnpm demo:support-refund
node packages/cli/dist/cli.js report --audit .enforra/audit.jsonl
pnpm demo:observe
node packages/cli/dist/cli.js report --audit .enforra/observe-demo-audit.jsonl
```

## Step by step

1. Write your rules, and put `mode: observe` at the top of the policy file. This is a whole policy you can copy; it is the refund policy from the table above:

```yaml
version: 1
mode: observe
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    description: Allow small refunds automatically
    match:
      agent: support-agent
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: lte
        value: 50
    decision: allow

  - id: approve-medium-refunds
    description: Require approval for medium refunds
    priority: 20
    match:
      agent: support-agent
      tool: stripe.refund
    conditions:
      all:
        - field: args.amount
          operator: gt
          value: 50
        - field: args.amount
          operator: lte
          value: 500
    decision: require_approval

  - id: block-large-refunds
    description: Block large refunds
    priority: 10
    match:
      agent: support-agent
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: gt
        value: 500
    decision: block
```

2. Let the agent work with this policy for some days. Every call runs as before, and every decision is written to the audit log.
3. Look at the report, above all at the lines `Would have been blocked` and `Would have needed approval`. Each call under those lines is a call the policy would have stopped. Check that stopping it would have been right. The report names the tool and the rule. The amount and the other arguments stand in `.enforra/audit.jsonl`, with secrets hidden.
4. Repair the rules where the report shows a mistake: a limit that is too low, a tool that no rule names, a call that should need approval instead of a block. Then restart your application, let the agent work some more days and look again.
5. When the report says what you want, take the `mode: observe` line out of the policy file and restart your application, because it only reads the policy when it starts. From then on the policy is enforced: calls are stopped for the first time.

## What to look out for

- **Observe mode protects nothing.** Every call runs, also a call that no rule names, even though the default decision above is `block`. So observe mode is for a new policy, and not for one that already protects something. Never take a working policy back into observe mode to "test" a change, unless you accept that nothing is stopped meanwhile.
- **Some things cannot be undone.** In observe mode a tool that deletes data or moves money really deletes or moves it. For such a tool, `require_approval` is a better beginning than observe mode: the call waits for a person, and nothing happens before that person says yes.
- **`log_only` is something else.** `log_only` is the decision of one rule: that rule lets the call run and only writes it to the log, while all other rules still stop calls. Observe mode is a setting of the whole policy file, and no rule in it stops a call.
- **After the last step, your application has work to do.** When you take `mode: observe` out, a call with `require_approval` is stopped and waits. The application has to ask a person and run the call itself after a yes. The [refund approval demo](../examples/quickstart/refund-approval/README.md) shows how.
- **Old logs make large numbers.** A demo or a test run adds to the audit log every time. If the numbers in the report look too large, the log probably holds earlier runs; delete the file `.enforra/audit.jsonl` before a demo run. In your own project, keep the log, and see only the last day with `report --since 24h`.
