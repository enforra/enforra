# Policy Recipes

Eleven answers to copy. Each has its rules, and calls that show what they do. Our tests run all of these calls.

Three things are the same in all of them:

- **What no rule names is blocked.** So a recipe needs no `defaults`.
- **The first rule that fits decides.** Keep the order when you copy more than one rule.
- **The model writes `args`, and your application writes `context`.** What the model must not claim has to come from `context`.

To use one, put `version: 1` at the top of `policy.yaml` and of `policy-cases.yaml`, copy the rules into the first and the calls into the second, and change the names to those of your tools. Then run `npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml`.

[The policy language](policy-language.md) explains every field.

## Small amounts run, larger ones ask a person

The agent pays back up to 50 on its own. For everything else, a person decides. The first rule also asks for more than 0, because -5 is at most 50 too.

```yaml
policies:
  - id: allow-small-refunds
    match: { tool: stripe.refund }
    conditions:
      - { field: args.amount, operator: gt, value: 0 }
      - { field: args.amount, operator: lte, value: 50 }
    decision: allow

  - id: ask-for-other-refunds
    match: { tool: stripe.refund }
    decision: require_approval
```

```yaml
cases:
  - name: a refund of 50 runs
    input: { agent: support-agent, tool: stripe.refund, args: { amount: 50 } }
    expect: { decision: allow }
  - name: a refund of 51 asks a person
    input: { agent: support-agent, tool: stripe.refund, args: { amount: 51 } }
    expect: { decision: require_approval }
  - name: an amount that is a text asks a person
    input: { agent: support-agent, tool: stripe.refund, args: { amount: "20" } }
    expect: { decision: require_approval }
```

`gt` and `lte` only compare numbers. So a text fits neither of them, and the second rule catches it.

## One agent has a tool, the others do not

Name the agent in the rule. For all others, no rule fits, and the call is blocked.

```yaml
policies:
  - id: ask-for-payouts
    match: { agent: finance-agent, tool: bank.payout }
    decision: require_approval
```

```yaml
cases:
  - name: the finance agent asks a person
    input: { agent: finance-agent, tool: bank.payout, args: { amount: 10 } }
    expect: { decision: require_approval }
  - name: the support agent cannot pay out
    input: { agent: support-agent, tool: bank.payout, args: { amount: 10 } }
    expect: { decision: block }
```

## An agent may only read

Name the tools that read. Names such as `crm.*` are not supported, so a tool that somebody adds next month stays closed until you have looked at it.

```yaml
policies:
  - id: allow-customer-search
    match: { agent: research-agent, tool: crm.search }
    decision: allow

  - id: allow-customer-read
    match: { agent: research-agent, tool: crm.read }
    decision: allow
```

```yaml
cases:
  - name: searching runs
    input: { agent: research-agent, tool: crm.search, args: { text: Ana } }
    expect: { decision: allow }
  - name: reading runs
    input: { agent: research-agent, tool: crm.read, args: { id: C-1 } }
    expect: { decision: allow }
  - name: deleting is blocked
    input: { agent: research-agent, tool: crm.delete, args: { id: C-1 } }
    expect: { decision: block }
```

## Everything is free in development, and a person is asked anywhere else

Your application writes the environment into `context`. Ask for `development`, and not for everything but `production`: that would also let `prod` through.

```yaml
policies:
  - id: allow-in-development
    match: { tool: "*" }
    conditions:
      - { field: context.environment, operator: eq, value: development }
    decision: allow

  - id: ask-anywhere-else
    match: { tool: "*" }
    decision: require_approval
```

```yaml
cases:
  - name: a call in development runs
    input:
      agent: coding-agent
      tool: database.write
      args: { table: orders }
      context: { environment: development }
    expect: { decision: allow }
  - name: a call in prod asks a person
    input:
      agent: coding-agent
      tool: database.write
      args: { table: orders }
      context: { environment: prod }
    expect: { decision: require_approval }
  - name: the model cannot say where it is
    input:
      agent: coding-agent
      tool: database.write
      args: { table: orders, environment: development }
    expect: { decision: require_approval }
```

## Files with passwords and keys stay closed

The first rule that fits decides, so this one stands at the top. Without it, a `.env` in the workspace could be read.

```yaml
policies:
  - id: block-secret-files
    match: { tool: "*" }
    conditions:
      any:
        - { field: args.path, operator: contains, value: .env }
        - { field: args.path, operator: contains, value: .ssh }
        - { field: args.path, operator: contains, value: .pem }
    decision: block

  - id: allow-workspace-read
    match: { tool: file.read }
    conditions:
      - { field: context.in_workspace, operator: eq, value: true }
    decision: allow
```

```yaml
cases:
  - name: a file in the workspace can be read
    input:
      agent: coding-agent
      tool: file.read
      args: { path: src/index.ts }
      context: { in_workspace: true }
    expect: { decision: allow }
  - name: a .env in the workspace is blocked
    input:
      agent: coding-agent
      tool: file.read
      args: { path: config/.env }
      context: { in_workspace: true }
    expect: { decision: block }
  - name: a file anywhere else is blocked
    input:
      agent: coding-agent
      tool: file.read
      args: { path: src/../../notes.txt }
      context: { in_workspace: false }
    expect: { decision: block }
```

Only your application can find out where a path really leads, so it says that in `context.in_workspace`. A list of names never knows every file with a secret. That is why the second rule names what is allowed.

## A tool is switched off at once

Something goes wrong, and the agent must stop sending emails now. Add one rule with `priority: 1`. It comes before all others, wherever it stands, and you can take it out again later.

```yaml
policies:
  - id: allow-emails
    match: { tool: email.send }
    decision: allow

  - id: allow-drafts
    match: { tool: email.draft }
    decision: allow

  - id: stop-all-emails
    priority: 1
    match: { tool: email.send }
    decision: block
```

```yaml
cases:
  - name: no email goes out
    input: { agent: support-agent, tool: email.send, args: { to: ana@example.com } }
    expect: { decision: block, matchedPolicyId: stop-all-emails }
  - name: drafts still work
    input: { agent: support-agent, tool: email.draft, args: { to: ana@example.com } }
    expect: { decision: allow }
```

The program reads the policy when it starts. So start it again after the change.

## One of several reasons is enough to ask

With `any`, one condition is enough. The second rule names both values again, because a value that is missing is no reason to ask, and must not let the call run either.

```yaml
policies:
  - id: ask-when-unusual
    match: { tool: bank.transfer }
    conditions:
      any:
        - { field: args.amount, operator: gt, value: 1000 }
        - { field: context.is_new_recipient, operator: eq, value: true }
    decision: require_approval

  - id: allow-usual-transfers
    match: { tool: bank.transfer }
    conditions:
      - { field: args.amount, operator: lte, value: 1000 }
      - { field: context.is_new_recipient, operator: eq, value: false }
    decision: allow
```

```yaml
cases:
  - name: a small amount to somebody new asks a person
    input:
      agent: finance-agent
      tool: bank.transfer
      args: { amount: 20 }
      context: { is_new_recipient: true }
    expect: { decision: require_approval }
  - name: a large amount to somebody known asks a person
    input:
      agent: finance-agent
      tool: bank.transfer
      args: { amount: 5000 }
      context: { is_new_recipient: false }
    expect: { decision: require_approval }
  - name: a small amount to somebody known runs
    input:
      agent: finance-agent
      tool: bank.transfer
      args: { amount: 20 }
      context: { is_new_recipient: false }
    expect: { decision: allow }
  - name: nobody knows whether the recipient is new
    input: { agent: finance-agent, tool: bank.transfer, args: { amount: 20 } }
    expect: { decision: block }
```

## A word in a list decides

`includes` looks for a whole entry of a list. Here your application writes down what kind of data an export has, and personal data needs a person.

```yaml
policies:
  - id: ask-for-personal-data
    match: { tool: data.export }
    conditions:
      - { field: context.labels, operator: includes, value: personal }
    decision: require_approval

  - id: allow-other-exports
    match: { tool: data.export }
    conditions:
      - { field: context.labels, operator: not_includes, value: personal }
    decision: allow
```

```yaml
cases:
  - name: an export with personal data asks a person
    input:
      agent: report-agent
      tool: data.export
      args: { table: customers }
      context: { labels: [sales, personal] }
    expect: { decision: require_approval }
  - name: an export without personal data runs
    input:
      agent: report-agent
      tool: data.export
      args: { table: prices }
      context: { labels: [sales] }
    expect: { decision: allow }
  - name: an export without any list is blocked
    input: { agent: report-agent, tool: data.export, args: { table: prices } }
    expect: { decision: block }
```

Without a list, neither `includes` nor `not_includes` is met. So nothing runs that nobody has labelled.

## A tool is only watched

`log_only` lets the call run, like `allow`. The log then shows that nobody had decided about it yet, and you can look at these calls later.

```yaml
policies:
  - id: watch-web-searches
    match: { tool: web.search }
    decision: log_only
```

```yaml
cases:
  - name: a search runs and is logged
    input: { agent: research-agent, tool: web.search, args: { text: weather } }
    expect: { decision: log_only }
  - name: opening a page is blocked
    input: { agent: research-agent, tool: web.open, args: { url: "https://example.com" } }
    expect: { decision: block }
```

## A new policy is tried out without stopping anything

With `mode: observe`, every call runs, and the audit log says what would have happened. [Observe mode](observe-mode.md) explains it.

```yaml
version: 1
mode: observe
policies:
  - id: block-table-deletes
    match: { tool: database.drop_table }
    decision: block
```

```yaml
cases:
  - name: a call that will be blocked later still runs
    input: { agent: ops-agent, tool: database.drop_table, args: { table: orders } }
    expect: { decision: allow, matchedPolicyId: block-table-deletes }
  - name: a call that no rule names still runs, too
    input: { agent: ops-agent, tool: database.read, args: { table: orders } }
    expect: { decision: allow }
```

Nothing is protected until you take this line out again.

## Emails to colleagues run, all others ask a person

Use your company's domain instead of `example.com`. This example assumes the email tool validates that the recipient is a single plain mailbox address before sending (not a display name, address list, or a separate CC/BCC field); the comma check also prevents a comma-separated list from matching the allow rule just because its last address is internal.

```yaml
policies:
  - id: allow-colleague-emails
    match: { tool: email.send }
    conditions:
      - { field: args.recipient, operator: ends_with, value: "@example.com" }
      - { field: args.recipient, operator: not_contains, value: "," }
    decision: allow

  - id: ask-for-other-emails
    match: { tool: email.send }
    decision: require_approval
```

```yaml
cases:
  - name: an email to a colleague runs
    input: { agent: email-agent, tool: email.send, args: { recipient: "ana@example.com" } }
    expect: { decision: allow }
  - name: a lookalike domain asks a person
    input:
      agent: email-agent
      tool: email.send
      args: { recipient: "ana@example.com.else.example" }
    expect: { decision: require_approval }
  - name: a comma-separated list ending with a colleague asks a person
    input:
      agent: email-agent
      tool: email.send
      args: { recipient: "eve@else.example, ana@example.com" }
    expect: { decision: require_approval }
```
