# Enforra for Codex

[Enforra](https://enforra.com) checks every tool call of Codex before it runs. It can allow the call, block it, or ask a person. You see everything Codex did in one place, and you decide with rules.

It is the same plugin as [the one for Claude Code](README.md). This page says what is different for Codex.

## Start in three minutes

You need Codex 0.175 or newer, [Node.js](https://nodejs.org) 20 or newer, and an API key. You get one in your Enforra project, under API Keys.

1. Type this in your shell:

   ```bash
   codex plugin marketplace add enforra/enforra
   codex plugin add enforra-guard@enforra
   codex features disable unified_exec_tty
   ```

   The last line is there because Codex can open a program, such as a shell, and type into it later. It shows no plugin what it types. With this line, it cannot do that anymore.

2. Write the API key into the file `~/.codex/.env`. Make the file if there is none.

   ```text
   ENFORRA_API_KEY=your key
   ```

3. Start `codex`. It says "Hooks need review". Choose **Trust all and continue**, or look at them first with **Review hooks**. Until you trust them, nothing is checked, and `codex exec` does not tell you so.

4. Let Codex do something. In Enforra, the call shows up under Activity, from the agent `codex`.

A new project in Enforra only watches (Observe). Nothing is stopped until you switch the project to Enforce, or a single rule.

**Does every call stop with `PreToolUse hook failed`?** Then Codex could not start the check. Either it did not find Node.js, or it has got a new version of this plugin that you have not trusted yet. Codex fetches new versions by itself. Start `codex` again and choose **Trust all and continue**.

## What happens to a tool call

| Enforra                        | Codex                                                                                                                                                                                          |
| :----------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| allows it                      | goes on as always. Its own sandbox still applies, and it still asks you when it would have asked before. The plugin never allows anything by itself.                                           |
| blocks it                      | does not run the call. Codex reads why, such as `Blocked by Enforra: No production deploys on Fridays`.                                                                                        |
| wants an approval              | waits until somebody answers in Enforra, 5 minutes at most. After a yes the call runs once, exactly as it was approved. Otherwise it does not run.                                             |
| limits an argument             | does not run the call, and tells Codex the limit. Codex can make the call again within it.                                                                                                     |
| does not answer                | goes on with the few calls that only read, such as looking at a picture, and tells you that they were not checked. Every other call stops and says what is wrong. That includes every command. |
| has no actions left this month | goes on in a project that only watches, and tells you once in each session that Enforra neither checks nor records the calls. In Enforce mode, every call that is checked stops.               |

## Rules

| Tool                        | What Codex does with it                                                   | Rules can look at                                                                                                                                               |
| :-------------------------- | :------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Bash`                      | runs a command. It reads and searches files this way too                  | `args.command`, and [what a script does](README.md#what-a-script-does)                                                                                          |
| `Edit`                      | changes files                                                             | `args.file_path`, the full name, or a list of names when it changes several files. `args.change`, which is `add`, `update`, `delete` or `move` for each of them |
| `Agent`                     | starts a subagent. What the subagent does is checked like everything else |                                                                                                                                                                 |
| `webrun`                    | searches the web or opens a page                                          |                                                                                                                                                                 |
| `view_image`                | looks at a picture                                                        | `args.path`                                                                                                                                                     |
| `mcp__github__create_issue` | uses the tool `create_issue` of the MCP server `github`                   | its arguments                                                                                                                                                   |

`Bash`, `Edit` and `Agent` have the same names in Claude Code, so one rule covers both. Claude Code writes new files with `Write`. There, a rule about files needs both names.

In Enforce mode, a call without a matching rule is blocked. A rule with the name of the tool is enough. When two rules match, the stricter one counts. A first set of rules could be:

| Tool                          | Decision         | When                                        |
| :---------------------------- | :--------------- | :------------------------------------------ |
| `Bash`                        | allow            |                                             |
| `Edit`, `Agent`, `view_image` | allow            |                                             |
| `Bash`                        | require approval | `args.command` contains `git push`          |
| `Bash`                        | require approval | `context.script.deletes_data` equals `true` |
| `Bash`                        | require approval | `context.script.hides_code` equals `true`   |
| `Bash`                        | require approval | `context.script.not_read` equals `true`     |
| `Bash`                        | require approval | `args.command` contains `codex`             |
| `Edit`                        | require approval | `args.file_path` contains `.codex/`         |

The last two make sure that Codex does not switch this check off by itself. Have them also when you use Auto-Approval.

A rule about a command looks at its text. Codex can reach the same goal in another way, for example with a script. Where it really matters, allow only what is needed instead of listing what is forbidden.

## What is sent to Enforra, and what is not

The same as from Claude Code: see [What is sent to Enforra, and what is not](README.md#what-is-sent-to-enforra-and-what-is-not). Texts stay on your computer, and so do the scripts that a command starts. These things are different:

- When Codex changes files, Enforra gets the names of the files and what happens to each of them. No line of the change is sent, also when Codex hands it over in a command (`apply_patch <<'EOF'`). Under protection, such a patch has to stand alone. With other commands around it, no rule about a file would see it, so the call stops, and Codex is told to make it again without them.
- Any other command is sent as it is, also one that writes a file (`cat > notes.txt <<'EOF'`).
- Codex does not say what a command is for, and it does not tell a plugin whether a command worked. So an approved command counts as executed as soon as it has run.

Write a file name after `ENFORRA_SENT_LOG` to see everything that was sent, line by line.

## Settings

Codex has no settings for plugins. They come from the environment, or from the file `~/.codex/.env`. Start Codex again after a change.

| Variable                         |                                                                                                                                                            |
| :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENFORRA_API_KEY`                | The key of your project.                                                                                                                                   |
| `ENFORRA_CODEX_AGENT_KEY`        | The name in Enforra, `codex` unless you change it. With `codex-jane` and `codex-tom` you see who did what.                                                 |
| `ENFORRA_CODEX_ENVIRONMENT`      | `development` unless you change it.                                                                                                                        |
| `ENFORRA_CODEX_CHECK_READS`      | With `false`, Enforra neither checks nor records looking at pictures and reading MCP resources, notes and skills. Rules about these tools then do nothing. |
| `ENFORRA_CODEX_APPROVAL_MINUTES` | How long a call waits for a person. 5 unless you change it, 60 at most.                                                                                    |
| `ENFORRA_CODEX_SEND`             | Names of arguments, such as `body, comment`. These texts are sent after all. The text of your files never is.                                              |
| `ENFORRA_CODEX_HIDE`             | Names of arguments, such as `customer_name, iban`. Their values stay here. This counts more than the line above.                                           |
| `ENFORRA_SENT_LOG`               | A file for everything that is sent. A full path, or one that begins with `~/`.                                                                             |
| `ENFORRA_API_BASE`               | Only for Enforra in your own cloud.                                                                                                                        |

Every check is one request to Enforra and counts as one action of your plan.

**The key.** Commands that Codex runs get its environment, and the key with it. To keep the key from them, add this to `~/.codex/config.toml`. If the first line is there already, add only the second one below it.

```toml
[shell_environment_policy]
exclude = ["ENFORRA_*"]
```

A command can still read the file `~/.codex/.env` itself. With this key somebody can ask Enforra for decisions. They cannot see or approve anything in your project.

## For a whole company

Codex reads one file that nobody can overrule with their own settings: `/etc/codex/requirements.toml`, on Windows `%ProgramData%\OpenAI\Codex\requirements.toml`. Copy the folder [plugin](plugin) of this repository to every computer, for example to `/opt/enforra-guard`, and write into that file:

```toml
[features]
hooks = true
unified_exec_tty = false

[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "node /opt/enforra-guard/hooks/enforra.mjs codex"
async = true

[[hooks.PreToolUse]]
matcher = "*"
[[hooks.PreToolUse.hooks]]
type = "command"
command = "node /opt/enforra-guard/hooks/enforra.mjs codex"
timeout = 3720
onFailure = "block"

[[hooks.PostToolUse]]
matcher = "*"
[[hooks.PostToolUse.hooks]]
type = "command"
command = "node /opt/enforra-guard/hooks/enforra.mjs codex"
timeout = 20
```

Then nobody has to trust anything, and nobody can switch the check off in their settings. Each developer only needs a key in `~/.codex/.env`. Until it is there, every command stops. Do not install the plugin as well, or every call is checked twice.

## What is not checked

- What you do yourself, such as commands after `!`.
- What Codex types into a program that is already open, unless you have turned that off as in step 1.
- Searches of the web that run on the servers of OpenAI. `web_search = "disabled"` in `~/.codex/config.toml` turns them off.
- Tools with which Codex only talks to you or organises its own work, such as its plan. They are listed under `NOT_CHECKED` in [codex.mjs](plugin/hooks/codex.mjs).
- Codex without your trust in the hooks, with `hooks = false` in its settings, or with `--ignore-user-config`.
- Codex in the cloud, unless you set up the plugin there too.

Whoever controls the computer can remove the plugin. The file for a whole company helps against that.

## Remove it

```bash
codex plugin remove enforra-guard@enforra
codex plugin marketplace remove enforra
codex features enable unified_exec_tty
```

The last line lets Codex type into open programs again. Then delete the lines with `ENFORRA_` from `~/.codex/.env`.

## For developers

[enforra.mjs](plugin/hooks/enforra.mjs) is the common part, [codex.mjs](plugin/hooks/codex.mjs) says what is special about Codex, and [codex.json](plugin/hooks/codex.json) tells Codex when to start them. It was tested with Codex 0.175 to 0.180 on Linux, in `codex exec`.

```bash
CODEX_BIN=$(which codex) node --test test/*.test.mjs   # also the real Codex, with a script instead of a model
```
