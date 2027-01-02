# Policy packs

These YAML files are copy-ready templates for common agent and MCP tool risks. They use Enforra policy version 1 syntax documented in [docs/policy-language.md](../docs/policy-language.md).

## How to use

Try the coding agent pack from the repository root. The CLI checks the expected decisions without running the tools.

```bash
npx @enforra/cli test --policy policy-packs/coding-agent-safe-defaults.yaml --cases policy-packs/coding-agent-safe-defaults.cases.yaml
```

Every case should pass. For example, reading a `.env` file is blocked and installing a package requires approval.

To use the pack in your application:

1. Copy [coding-agent-safe-defaults.yaml](coding-agent-safe-defaults.yaml) and [coding-agent-safe-defaults.cases.yaml](coding-agent-safe-defaults.cases.yaml) into your application's `policies/` directory.
2. Pass `policyPath: "./policies/coding-agent-safe-defaults.yaml"` to `createEnforraClient`.
3. Match the agent and tool names in both files to your application. For example, your tool might be called `filesystem.read` instead of `file.read`. What only your application can know stands in `context`, such as `inside_project`.
4. From your application root, rerun the tests whenever you change a rule.

```bash
npx @enforra/cli test --policy policies/coding-agent-safe-defaults.yaml --cases policies/coding-agent-safe-defaults.cases.yaml
```

Runnable examples may load `policies/starter/*` or example-local policies instead of these packs directly. See [docs/examples.md](../docs/examples.md) for which file each demo uses.

## Packs

| Pack                 | File                                                               | Primary demo                                                                               |
| -------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Coding agent safety  | [coding-agent-safe-defaults.yaml](coding-agent-safe-defaults.yaml) | `pnpm demo:mcp-coding` (example-local policy) or adapt for `shell.run` / `file.read` tools |
| File agent           | [file-agent.yaml](file-agent.yaml)                                 | none yet, see `file-agent.cases.yaml`                                                      |
| Support agent safety | [support-agent-controls.yaml](support-agent-controls.yaml)         | `pnpm demo:support-refund`                                                                 |
| Shop agent           | [shop-agent.yaml](shop-agent.yaml)                                 | none yet, see `shop-agent.cases.yaml`                                                      |
| MCP production guard | [mcp-production-guard.yaml](mcp-production-guard.yaml)             | `pnpm demo:mcp-guard`                                                                      |
| Database write guard | [database-write-guard.yaml](database-write-guard.yaml)             | `pnpm demo:db-enforra`                                                                     |
| Cloud agent          | [cloud-agent.yaml](cloud-agent.yaml)                               | none yet, see `cloud-agent.cases.yaml`                                                     |
| Email agent          | [email-agent.yaml](email-agent.yaml)                               | none yet, see `email-agent.cases.yaml`                                                     |
| Social media agent   | [social-media-agent.yaml](social-media-agent.yaml)                 | none yet, see `social-media-agent.cases.yaml`                                              |
| Phone agent          | [phone-agent.yaml](phone-agent.yaml)                               | none yet, see `phone-agent.cases.yaml`                                                     |
| Slack agent          | [slack-agent.yaml](slack-agent.yaml)                               | none yet, see `slack-agent.cases.yaml`                                                     |
| Browser agent        | [browser-agent.yaml](browser-agent.yaml)                           | none yet, see `browser-agent.cases.yaml`                                                   |
| Calendar agent       | [calendar-agent.yaml](calendar-agent.yaml)                         | none yet, see `calendar-agent.cases.yaml`                                                  |
| CRM agent            | [crm-agent.yaml](crm-agent.yaml)                                   | none yet, see `crm-agent.cases.yaml`                                                       |
| Ticket agent         | [ticket-agent.yaml](ticket-agent.yaml)                             | none yet, see `ticket-agent.cases.yaml`                                                    |
| Hiring agent         | [hiring-agent.yaml](hiring-agent.yaml)                             | none yet, see `hiring-agent.cases.yaml`                                                    |
| GitHub agent         | [github-agent.yaml](github-agent.yaml)                             | none yet, see `github-agent.cases.yaml`                                                    |
| Payments agent       | [payments-agent.yaml](payments-agent.yaml)                         | none yet, see `payments-agent.cases.yaml`                                                  |
| Accounting agent     | [accounting-agent.yaml](accounting-agent.yaml)                     | none yet, see `accounting-agent.cases.yaml`                                                |
| Package agent        | [package-agent.yaml](package-agent.yaml)                           | none yet, see `package-agent.cases.yaml`                                                   |
| Wallet agent         | [wallet-agent.yaml](wallet-agent.yaml)                             | none yet, see `wallet-agent.cases.yaml`                                                    |

Two rules of thumb. Name what is allowed, and not what is forbidden: `eq development` is safe, and `neq production` also lets `prod` through. And read what only your application can know, such as the environment or an approval, from `context`. The model writes `args`.

Every rule has a test case. Change the names of the tools and the cases to yours before you rely on a pack.
