# Policy Testing

Enforra includes a local policy simulator for testing policy behavior before agent tool calls run.

Policy tests are useful because policy files are executable safety configuration. A small YAML change can decide whether a callback runs, is blocked, or is marked as requiring approval.

## Run All Policy Tests

```bash
pnpm policy:test:all
```

Run one example suite:

```bash
pnpm policy:test:support-refund
pnpm policy:test:openai-style
pnpm policy:test:mcp-style
pnpm policy:test:approval-evidence
```

The runner exits non-zero if any case fails.

## Test a folder

Keep each policy and its cases in the same folder. From the repository root, try the bundled policy packs:

```bash
npx @enforra/cli test --folder policy-packs
```

The CLI checks only the named folder. It skips subfolders and files other than `.yaml` and `.yml`. A policy named `email.yaml` needs one matching file such as `email.cases.yaml` or `email-cases.yml`. If both exist, the CLI reports the ambiguity so you can choose which to keep.

A failed case or a file that cannot load does not stop the other pairs from running. The command exits with 1 if any pair fails, a file has no partner, a match is ambiguous, or the folder contains no policies. It exits with 0 only when every pair passes.

You can combine `--folder` with `--junit` only. For cases stored elsewhere, traces or JSON output, test one policy at a time with `--policy` and `--cases`.

## Test a policy with Python

The Python package has the command for one policy too, so you do not need Node.js:

```bash
python -m enforra test --policy policy-packs/payments-agent.yaml --cases policy-packs/payments-agent.cases.yaml
```

It reads the same files, prints the same results and uses the same exit codes: 0 when every case passes, 1 when a case fails or a file has a mistake. It has no `--folder`, `--junit`, `--json` or `--trace`.

It needs version 0.5.0 or newer: `python -m pip install --upgrade enforra`.

## Case File Format

Policy case files are YAML.

```yaml
version: 1
cases:
  - name: small refund is allowed
    input:
      agent: support-agent
      tool: stripe.refund
      args:
        amount: 20
      context:
        environment: production
    expect:
      decision: allow
      matchedPolicyId: allow-small-refunds
```

Each case includes:

- `name`: readable test name.
- `input.agent`: agent identifier.
- `input.tool`: tool name.
- `input.args`: tool arguments.
- `input.context`: optional runtime context.
- `expect.decision`: expected decision.
- `expect.matchedPolicyId`: optional expected matched policy id.

If `matchedPolicyId` is omitted, the simulator only checks the decision.

## Readable Output

Enforra formats results to be immediately understandable by developers and in CI logs.

Passing output:

```text
Policy test results

PASS  small refund is allowed
  agent: support-agent
  tool: stripe.refund
  expected: allow
  actual: allow
  matched policy: allow-small-refunds

Summary:
1 passed, 0 failed
Rules without a case: block-large-refunds
```

The summary lists any rules that never decided a case, in policy file order. This hint does not change the exit code. A failed case still counts toward coverage for the rule that actually decided it. When every rule has decided a case, the summary omits the hint.

Failing output:

```text
Policy test results

FAIL  small refund is allowed
  agent: support-agent
  tool: stripe.refund
  args: {"amount":20}
  expected: block
  actual: allow
  matched policy: allow-small-refunds
  reason: matched policy allow-small-refunds
  problem: expected decision block, received allow

Summary:
0 passed, 1 failed
Rules without a case: block-large-refunds
```

### JSON Output (`--json`)

With `--json`, the report always includes `untestedPolicyIds`. The array is empty when every rule has decided a case.

```json
{
  "total": 1,
  "passed": 0,
  "failed": 1,
  "untestedPolicyIds": ["block-large-refunds"],
  "cases": [
    {
      "name": "small refund is allowed",
      "agent": "support-agent",
      "tool": "stripe.refund",
      "expected": "block",
      "actual": "allow",
      "matchedPolicyId": "allow-small-refunds",
      "expectedMatchedPolicyId": "allow-small-refunds",
      "reason": "matched policy allow-small-refunds",
      "passed": false,
      "errors": ["expected decision block, received allow"]
    }
  ]
}
```

## Add Policy Tests to CI

Commit your policy as `policies/agent.yaml` and its cases as `policies/agent.cases.yaml`, or change the two paths below to match your project. Both examples use Node.js 24 and need no secrets. Pinning the CLI version prevents unexpected CLI upgrades. Its dependencies can still change. To lock those too, install the CLI as a dev dependency, commit your lockfile and use `npm ci` before running the local CLI.

Both jobs run `lint` first. When it finds a duplicate rule ID or a rule that never decides, the job fails with exit code 1. It does not find every such rule, so keep test cases for the important ones. If lint passes, `test` runs the cases and exits with 0 when they all pass. If a case fails, the CLI prints the expected and actual decisions and exits with 1, which fails the job.

### GitHub Actions

Save this workflow as `.github/workflows/policies.yml` to check each pull request.

```yaml
name: Policy tests

on: pull_request

permissions:
  contents: read

jobs:
  policies:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npx --yes @enforra/cli@0.11.0 lint --policy policies/agent.yaml
      - run: npx --yes @enforra/cli@0.11.0 test --policy policies/agent.yaml --cases policies/agent.cases.yaml
```

### GitLab CI

Add this job to `.gitlab-ci.yml`. If your pipeline defines custom stages, use a stage listed in your configuration.

```yaml
policy-tests:
  stage: test
  image: node:24
  script:
    - npx --yes @enforra/cli@0.11.0 lint --policy policies/agent.yaml
    - npx --yes @enforra/cli@0.11.0 test --policy policies/agent.yaml --cases policies/agent.cases.yaml
```

In the Enforra repository itself, `pnpm policy:test:all` runs the example suites.

### Publish JUnit results

To show individual cases in your CI test view, run the CLI on one policy or a folder and configure your build to collect `report.xml` as a JUnit report even when the command fails.

```bash
npx @enforra/cli test --policy policy-packs/email-agent.yaml --cases policy-packs/email-agent.cases.yaml --junit report.xml
```

To collect all policy packs in one report, run:

```bash
npx @enforra/cli test --folder policy-packs --junit report.xml
```

Each policy gets a suite named after its file. A missing, ambiguous or unreadable pair appears as a failed test so you can see the problem alongside the results of other policies. An orphan case file or an empty folder also produces a failed test.

The CLI writes the file relative to the working directory and replaces an existing report. Each case uses the tool name as its class and the case name as its test name. Failed cases include the differences between expected and actual results.

The command still prints its usual output and exits with 0 when every case passes or 1 when a case fails. When testing a single policy, you can also combine `--junit` with `--json` or `--trace`. In that mode, if either input fails to load, the CLI reports the error on the console and does not write a report.

## Direct Runner Usage

The root scripts build `@enforra/policy-simulator` and run the compiled local CLI:

```bash
pnpm --filter @enforra/policy-simulator build
node packages/policy-simulator/dist/cli.js \
  --policy policies/starter/support-agent.yaml \
  --cases examples/quickstart/support-refund-node/policy-cases.yaml
```

Options:

- `--policy <path>`: Path to the YAML policy file.
- `--cases <path>`: Path to the YAML test cases file.
- `--trace`: Enable evaluation trace printouts for failed cases.
- `--json`: Output results in structured JSON format instead of human-readable text.

## Limitations

- The simulator evaluates policy only. It does not execute real tool callbacks.
- It does not test audit logging.
- It does not simulate hosted approval workflows.
- It does not proxy MCP traffic or call external services.
- It does not prove that every application tool call is routed through Enforra.

Use policy tests alongside SDK tests, integration tests, and code review for risky tool wiring.
