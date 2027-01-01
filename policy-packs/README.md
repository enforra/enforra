# Policy packs

These YAML files are copy-ready templates for common agent and MCP tool risks. They use Enforra policy version 1 syntax documented in [docs/policy-language.md](../docs/policy-language.md).

## How to use

1. Copy a pack into your application (for example `./policies/coding-agent.yaml`).
2. Pass the path to `createEnforraClient({ policyPath: "..." })`.
3. Copy the file with test cases as well (for example `coding-agent-safe-defaults.cases.yaml`), and run it whenever you change a rule: `npx @enforra/cli test --policy policies/coding-agent.yaml --cases policies/coding-agent.cases.yaml`.
4. Ensure `match.tool` values match the tool names your application registers. Demos use different naming (`terminal.run` vs `shell.run`, `filesystem.read` vs `file.read`).

Runnable examples may load `policies/starter/*` or example-local policies instead of these packs directly. See [docs/examples.md](../docs/examples.md) for which file each demo uses.

## Packs

| Pack                 | File                                                               | Primary demo                                                                               |
| -------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Coding agent safety  | [coding-agent-safe-defaults.yaml](coding-agent-safe-defaults.yaml) | `pnpm demo:mcp-coding` (example-local policy) or adapt for `shell.run` / `file.read` tools |
| Support agent safety | [support-agent-controls.yaml](support-agent-controls.yaml)         | `pnpm demo:support-refund`                                                                 |
| MCP production guard | [mcp-production-guard.yaml](mcp-production-guard.yaml)             | `pnpm demo:mcp-guard`                                                                      |
| Database write guard | [database-write-guard.yaml](database-write-guard.yaml)             | `pnpm demo:db-enforra`                                                                     |
| Email agent          | [email-agent.yaml](email-agent.yaml)                               | none yet, see `email-agent.cases.yaml`                                                     |
| Slack agent          | [slack-agent.yaml](slack-agent.yaml)                               | none yet, see `slack-agent.cases.yaml`                                                     |
| GitHub agent         | [github-agent.yaml](github-agent.yaml)                             | none yet, see `github-agent.cases.yaml`                                                    |
| Payments agent       | [payments-agent.yaml](payments-agent.yaml)                         | none yet, see `payments-agent.cases.yaml`                                                  |

Two rules of thumb. Name what is allowed, and not what is forbidden: `eq development` is safe, and `neq production` also lets `prod` through. And read what only your application can know, such as the environment or an approval, from `context`. The model writes `args`.

Rules marked with YAML comments as not demonstrated are valid policy syntax but are not exercised by a runnable demo in this repository. Customize tool names and add policy test cases before relying on them in production.
