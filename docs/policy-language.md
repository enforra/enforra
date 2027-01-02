# Policy Language

Policy version 1 supports exact matches on `agent` and `tool` plus generic conditions over dot paths in `args` and `context`. The Node and the Python package read a policy in the same way.

For rules to copy, see the [eleven recipes](policy-recipes.md).

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: approve-production-shell
    match:
      agent: coding-agent
      tool: shell.run
    conditions:
      - field: context.environment
        operator: eq
        value: production
    decision: require_approval
```

Supported decisions are `allow`, `block`, `require_approval`, and `log_only`.

Supported condition operators are `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `starts_with`, `ends_with`, `includes`, and `not_includes`.

Condition fields use dot paths rooted at `args` or `context`, such as `args.amount`, `args.recipient`, or `context.environment`. A flat condition array means all conditions must pass. Grouped conditions can express `all`, `any`, or both.

## Policy reference

- `match.agent`: optional exact string match on the incoming agent name, or `"*"` for every agent.
- `match.tool`: optional exact string match on the incoming tool name, or `"*"` for every tool. Patterns such as `web.*` are not supported.
- `priority`: optional positive integer. Lower numbers evaluate first.
- `conditions`: optional flat list of condition checks, or an object with `all` and/or `any` groups.
- `field`: dot-path into either `args.*` or `context.*`.
- `operator`: one of `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `starts_with`, `ends_with`, `includes`, `not_includes`.
- `value`: literal value used by the operator. `gt`, `gte`, `lt` and `lte` need a number without quotes, `contains`, `not_contains`, `starts_with` and `ends_with` a text.

Evaluation behavior:

1. Policies with `priority` are evaluated before policies without `priority`.
2. Lower priority numbers evaluate first.
3. Policies with the same priority keep file order.
4. Policies without priority keep file order after prioritized policies.
5. First matching policy wins after priority ordering.
6. If no policy matches, Enforra uses `defaults.decision`.
7. If no default decision is configured, Enforra returns `block`.

## Texts and lists

`contains` and `not_contains` look for a part of a text, `starts_with` and `ends_with` for its start and its end (from `@enforra/policy-core` 0.4.2 and `enforra` for Python 0.6.0; older versions refuse the policy). `includes` and `not_includes` look for a whole entry of a list: `["package_install"]` includes `package_install`, but not `package`.

With `includes`, a rule can use the signals that [`@enforra/command-guard`](../packages/command-guard/README.md) finds in a command:

```yaml
- id: approve-package-changes
  match:
    tool: terminal.run
  conditions:
    - field: args.signals
      operator: includes
      value: package_mutation
  decision: require_approval
```

For any other kind of value, none of the six is met. So a rule for a text does not open when the model sends a list instead: with `not_contains` `".env"`, a call with the path `["/workspace/.env"]` is not allowed.

## The start and the end of a text

`contains` is often too much. `"@example.com"` also stands in `ana@example.com.else.example`, which is a different company. For an email address, the end counts:

```yaml
- id: allow-mail-to-colleagues
  match:
    tool: email.send
  conditions:
    - field: args.recipient
      operator: ends_with
      value: "@example.com"
  decision: allow
```

For a web address, it is the start. Write the `/` after the domain too: `https://example.com` is also the start of `https://example.com.else.example`.

- **A start is not a place.** `src/../.env` starts with `src/`. So `starts_with` is no protection for the paths of files, unless your application has resolved them before.
- **There is no `not_starts_with` and no `not_ends_with`.** It is safer to allow what you know, and to let the rest ask a person.
- Upper and lower case count, as with `contains`. And only one address may stand in the field: `eve@else.example, ana@example.com` ends with `@example.com` as well.

## A policy that cannot work does not load

A `block` rule that never matches is worse than an error, because nobody notices it. So a policy is refused when it is loaded, with the place of the mistake, if it has for example:

- a misspelled or unknown field, such as `condition` instead of `conditions`
- a condition whose `field` does not start with `args.` or `context.`
- a number in quotes for `gt`, `gte`, `lt` or `lte`, or a number without quotes for `contains`, `not_contains`, `starts_with` or `ends_with`
- an unquoted `yes`, `no`, `on` or `off`. Some programs read it as `true` or `false`, and others as a text. Write `true` or `false`, or put it in quotes. The same goes for numbers such as `007` and `1_000`

## Missing values and other types

A condition is only met when the value is there and has the right type. Otherwise the rule does not match, and the next one is tried:

| The call has                                        | `args.amount` `gt` `500` |
| --------------------------------------------------- | ------------------------ |
| `amount: 900`                                       | met                      |
| no `amount` at all, or another name such as `total` | not met                  |
| `amount: "900"`, a text                             | not met                  |

A text, a number and `true` or `false` can only be compared with their own kind, and `null`, a list or an object with none. What cannot be compared can stop a call, and never let one through:

- `neq` is met for it in a rule that blocks or asks, and not in a rule that lets the call run. With `neq` `production`, an `allow` rule is met for `staging`, but not for `null`, which usually means that nobody knows, nor for `["production"]`, which a tool may take for the text.
- Many programs write `1` for `true` and `0` for `false`. So `eq` `true` is met for `1` in a rule that blocks or asks, and not in a rule that lets the call run.

So do not rely on a `block` rule alone. Let `defaults.decision` be `block`, and allow what you know:

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-small-refunds
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: lte
        value: 500
    decision: allow
```

Here a refund without an amount, or with a text as the amount, is blocked.

## Creating your own policy

Create a YAML file in your application and pass its path to `createEnforraClient`. Starter policies are examples only; the SDK is not hardcoded to them.

```yaml
version: 1
defaults:
  decision: block
policies:
  - id: allow-research-read
    description: Allow read-only CRM lookup calls
    match:
      agent: research-agent
      tool: crm.lookup
    conditions:
      - field: args.accountId
        operator: contains
        value: acct_
    decision: allow

  - id: approve-production-write
    description: Require approval for production CRM updates
    match:
      agent: research-agent
      tool: crm.update
    conditions:
      - field: context.environment
        operator: eq
        value: production
    decision: require_approval
```

If no policy matches, Enforra uses `defaults.decision`. If no default is configured, the decision is `block`.

## Flat conditions

Flat condition arrays are supported for backwards compatibility and simple policies. Every condition must pass.

```yaml
policies:
  - id: approve-medium-refunds
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: gt
        value: 50
      - field: args.amount
        operator: lte
        value: 500
    decision: require_approval
```

## `all` groups

Use `all` when every condition in a group must pass.

```yaml
policies:
  - id: approve-medium-production-refunds
    match:
      tool: stripe.refund
    conditions:
      all:
        - field: args.amount
          operator: gte
          value: 100
        - field: args.amount
          operator: lte
          value: 500
        - field: context.environment
          operator: eq
          value: production
    decision: require_approval
```

## `any` groups

Use `any` when at least one condition in a group must pass.

```yaml
policies:
  - id: approve-external-or-sensitive-email
    match:
      tool: email.send
    conditions:
      any:
        - field: args.recipient
          operator: not_contains
          value: "@example.com"
        - field: args.subject
          operator: contains
          value: "confidential"
    decision: require_approval
```

## Combining `all` and `any`

When both `all` and `any` are present, both groups must pass. This example requires approval for package or shell commands in production.

```yaml
policies:
  - id: approve-production-command
    match:
      agent: coding-agent
    conditions:
      all:
        - field: context.environment
          operator: eq
          value: production
      any:
        - field: args.command
          operator: contains
          value: "npm install"
        - field: args.command
          operator: contains
          value: "rm "
    decision: require_approval
```

If `conditions` is omitted, the policy matches only on `match.agent` and/or `match.tool`. A policy with empty `match` and no `conditions` is rejected to avoid accidental global matches.

## Find rules that never decide

Run the linter before testing your policy:

```bash
npx @enforra/cli lint --policy policies/enforra.yaml
```

Suppose a rule asks for approval on refunds above 50. A later rule blocks refunds above 500 for the same agent and tool. Every refund above 500 already matches the approval rule, so the block never decides. Give the block a lower priority number or move it first if both rules have the same priority.

The linter reports duplicate IDs and checks whether **one** earlier rule covers every call that would match a later one. It uses evaluation order, respects agent and tool restrictions, and compares flat conditions and `all` groups. An earlier rule can have fewer conditions or a less restrictive numeric bound.

The check is conservative. It does not combine multiple rules or try to prove coverage from `any` alternatives. A clean result cannot guarantee every rule is reachable. Keep test cases for important decisions.

## Priority

Policy priority is optional. Use it when a high-risk rule should be checked before broader rules, even if the broader rule appears earlier in the file.

Lower numbers evaluate first:

```yaml
policies:
  - id: block-large-refunds
    priority: 10
    match:
      tool: stripe.refund
    conditions:
      - field: args.amount
        operator: gt
        value: 500
    decision: block

  - id: approve-medium-refunds
    priority: 20
    match:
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
```

Rules without priority are evaluated after prioritized rules. If two rules have the same priority, their file order is preserved. If no rules use priority, Enforra keeps the original file-order behavior exactly.
