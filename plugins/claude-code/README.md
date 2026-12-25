# Enforra for Claude Code

[Enforra](https://enforra.com) checks every tool call of Claude Code before it runs. It can allow the call, block it, or ask a person. You see everything Claude did in one place, and you decide with rules.

## Start in two minutes

You need Claude Code 2.1.332 or newer, [Node.js](https://nodejs.org) 20 or newer, and an API key. You get one in your Enforra project, under API Keys.

1. Type this in Claude Code:

   ```text
   /plugin install enforra-guard --marketplace enforra/enforra
   ```

2. Paste the API key when Claude Code asks for it. Then type `/reload-plugins`.

3. Let Claude do something. In Enforra, the call shows up under Activity, from the agent `claude-code`.

You can also install from your shell. That command does not ask for the key, so type `/plugin configure enforra-guard@enforra` in Claude Code afterwards.

```bash
claude plugin install enforra-guard --marketplace enforra/enforra
```

A new project in Enforra only watches (Observe). Nothing is stopped until you switch the project to Enforce, or a single rule.

If every call stops with `Executable not found in $PATH: "node"`, Claude Code cannot find Node.js.

## What happens to a tool call

| Enforra                        | Claude Code                                                                                                                                                                      |
| :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| allows it                      | goes on as always. Its own permission rules still apply, and it still asks you when it would have asked before. The plugin never allows anything by itself.                      |
| blocks it                      | does not run the call. Claude reads why, such as `Blocked by Enforra: No production deploys on Fridays`.                                                                         |
| wants an approval              | waits until somebody answers in Enforra, 5 minutes at most. After a yes the call runs once, exactly as it was approved. Otherwise it does not run.                               |
| limits an argument             | runs the call with the new value, such as a shorter timeout.                                                                                                                     |
| does not answer                | goes on with calls that only read, and tells you that they were not checked. Inside a subagent you do not see that message. Every other call stops and says what is wrong.       |
| has no actions left this month | goes on in a project that only watches, and tells you once in each session that Enforra neither checks nor records the calls. In Enforce mode, every call that is checked stops. |

## Rules

Rules look at the name of the tool and at its arguments. The most useful ones are `args.command` of `Bash`, `args.file_path` of `Edit` and `Write`, and `args.url` of `WebFetch`. `context.permission_mode` and `context.environment` work too. Rules cannot look at the text of a file, because Enforra never gets it.

In Enforce mode, a call without a matching rule is blocked. A rule with the name of the tool is enough. When two rules match, the stricter one counts. A first set of rules could be:

| Tool                                       | Decision         | When                               |
| :----------------------------------------- | :--------------- | :--------------------------------- |
| `Read`, `Glob`, `Grep`, `LSP`, `WebSearch` | allow            |                                    |
| `Edit`, `Write`                            | allow            |                                    |
| `Bash`                                     | allow            |                                    |
| `Bash`                                     | require approval | `args.command` contains `git push` |

Three things to know:

- A rule about a command looks at its text. Claude can reach the same goal in another way, for example with a script. Where it really matters, allow only what is needed instead of listing what is forbidden.
- Every tool of an MCP server needs its own rule, with its full name, such as `mcp__github__create_issue`.
- Rules that count the recipients or attachments of a message do not match for tools of MCP servers. Claude Code does not tell a hook the parameters of those tools.

## What is sent to Enforra

- The name of the tool and its arguments: commands, file names, web addresses, search words. Arguments of MCP tools are sent in full.
- The folder you work in, the permission mode, the id of the session, and the name of the subagent, skill or MCP server that is at work.
- For an approved call, whether it worked. Of an error only the exit code.

## What is not sent

- The text of your files. For `Write`, `Edit` and `NotebookEdit`, Enforra gets how long the text is and a fingerprint of it.
- What Claude writes to its subagents. Enforra gets a fingerprint of that too.
- What a tool returned, and your conversation with Claude.

Commands are sent as they are. Enforra hides values that look like a password or a token before it stores them. Still, a secret does not belong in a command.

The API key is kept by Claude Code: in the Keychain on a Mac, in `~/.claude/.credentials.json` on other systems. With this key somebody can ask Enforra for decisions. They cannot see or approve anything in your project.

## What is not checked

- What you do yourself: commands after `!`, and files you add with `@`.
- Tools with which Claude only talks to you or organises its own work, such as its to-do list. They are listed under `NOT_CHECKED` in [enforra.mjs](plugin/hooks/enforra.mjs).
- Claude Code started without plugins, with `--bare`, `--safe-mode` or `disableAllHooks`.
- Sessions in the cloud, unless you set up the plugin there too.

Whoever controls the computer can remove the plugin. For a whole company, turn it on in the [managed settings](https://code.claude.com/docs/en/managed-settings) of Claude Code. Then nobody can switch it off with their own settings:

```json
{
  "extraKnownMarketplaces": {
    "enforra": { "source": { "source": "github", "repo": "enforra/enforra" } }
  },
  "enabledPlugins": { "enforra-guard@enforra": true }
}
```

Every developer then enters the key once, with `/plugin configure enforra-guard@enforra`. Until then, only calls that read go on.

## Settings

`/plugin configure enforra-guard@enforra` opens them.

| Setting                         |                                                                                                                                                                                        |
| :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enforra API key                 | Without it, `ENFORRA_API_KEY` from the environment is used. Commands that Claude runs can read the environment, so this place is better.                                               |
| Name in Enforra                 | `claude-code` unless you change it. With `claude-code-jane` and `claude-code-tom` you see who did what.                                                                                |
| Environment                     | `development` unless you change it.                                                                                                                                                    |
| Check calls that only read      | On unless you change it. Off, Enforra neither checks nor records `Read`, `Glob`, `Grep`, `LSP`, `WebSearch` and the reading of MCP resources. Rules about these tools then do nothing. |
| Minutes to wait for an approval | 5 unless you change it, 60 at most.                                                                                                                                                    |
| Address of Enforra              | Only for Enforra in your own cloud. Without it, `ENFORRA_API_BASE` is used.                                                                                                            |

Every check is one request to Enforra and counts as one action of your plan. To save actions, turn off "Check calls that only read". On a Mac and on Linux, Claude Code also searches with `find` and `grep` in `Bash`. Those calls are still checked.

Behind a company proxy, set `NODE_USE_ENV_PROXY=1` next to `HTTPS_PROXY`. Node.js 22.21 or 24 and newer understand it.

## Remove it

```bash
claude plugin uninstall enforra-guard
```

This also deletes the API key and everything else the plugin saved.

## For developers

The plugin is one file, [enforra.mjs](plugin/hooks/enforra.mjs), without dependencies. It was tested with Claude Code 2.1.332 and 2.1.333 in the terminal, on macOS.

```bash
node --test test/*.test.mjs                                 # the hook, with a stand-in for Enforra
CLAUDE_BIN=$(which claude) node --test test/*.test.mjs      # also the real Claude Code, with a script instead of a model
claude plugin validate --strict ../.. && claude plugin validate --strict plugin
```
