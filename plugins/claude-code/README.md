# Enforra for Claude Code

[Enforra](https://enforra.com) checks every tool call of Claude Code before it runs. It can allow the call, block it, or ask a person. You see everything Claude did in one place, and you decide with rules.

Do you use Codex? The same plugin works there too: see [Enforra for Codex](CODEX.md).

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

Rules look at the name of the tool and at its arguments. The most useful ones are `args.command` of `Bash`, `args.file_path` of `Edit` and `Write`, and `args.url` of `WebFetch`. `context.permission_mode` and `context.environment` work too. Rules cannot look at the text of a file, because Enforra never gets it. But they can ask whether there is a password in it, and what a script does: see [A yes or a no about the texts](#a-yes-or-a-no-about-the-texts) and [What a script does](#what-a-script-does).

In Enforce mode, a call without a matching rule is blocked. A rule with the name of the tool is enough. When two rules match, the stricter one counts. A first set of rules could be:

| Tool                                       | Decision         | When                                        |
| :----------------------------------------- | :--------------- | :------------------------------------------ |
| `Read`, `Glob`, `Grep`, `LSP`, `WebSearch` | allow            |                                             |
| `Edit`, `Write`                            | allow            |                                             |
| `Bash`                                     | allow            |                                             |
| `Bash`                                     | require approval | `args.command` contains `git push`          |
| `Bash`                                     | require approval | `context.script.deletes_data` equals `true` |
| `Bash`                                     | require approval | `context.script.hides_code` equals `true`   |
| `Bash`                                     | require approval | `context.script.not_read` equals `true`     |

Three things to know:

- A rule about a command looks at its text. Claude can reach the same goal in another way, for example with a script. The last three rules above help with that. Where it really matters, allow only what is needed instead of listing what is forbidden.
- Every tool of an MCP server needs its own rule, with its full name, such as `mcp__github__create_issue`.
- Rules that count the recipients or attachments of a message do not match for tools of MCP servers. Claude Code does not tell a hook the parameters of those tools.

## What is sent to Enforra, and what is not

**Texts stay on your computer.** That is the content of a file, a message, a comment or the body of an email. Enforra gets one line in place of each text, such as `[text: 412 characters, fingerprint 9f86d081884c7d65]`. The fingerprint shows whether two texts are the same. The tool gets everything, as before.

**Sent,** because your rules and the people who approve need it:

- the name of the tool, and its commands, file names, web addresses and search words
- from the arguments of MCP tools: names, addresses, amounts, titles and ids
- the few words with which Claude says what a command or a subagent is for
- the folder you work in, the permission mode, the id of the session, and the name of the subagent, skill or MCP server that is at work
- for an approved call: whether it worked. Of an error only the exit code

**Never sent:** the text of your files, what Claude writes to its subagents, what a tool returned, and your conversation with Claude. Other texts in the arguments are only sent when you say so.

Commands are sent as they are. When Claude writes a file with a command, that text is sent too. Enforra hides values that look like a password or a token before it stores them. Still, a secret does not belong in a command.

### What counts as a text

- Its name says so: `message`, `body`, `content`, `subject`, `comment`, `description`, `answer` and more. The last word of the name counts, so `email_body` is a text too.
- Or it looks like one: it has more than 120 characters or more than one line.

Some values are sent even when they are long, because rules have to read them: `command`, `query`, `url`, `path`, `to`, `address`, `email` when it is an address, and more. All lists are at the top of [enforra.mjs](plugin/hooks/enforra.mjs).

A short text with an unusual name is sent as well, because nobody can tell it from a title. An example is `greeting`: `Hi Jane`. Under `/plugin configure enforra-guard@enforra` you can enter such names, and also the names of texts you do want to send. Then reviewers can read those texts, and rules can look inside. The text of your files is never sent.

**Look at your rules when you update.** In version 0.1, the texts of MCP tools were sent. Now a rule that would block or ask because of a word inside a text asks a person every time, because Enforra cannot look for the word. If a rule has to read an argument, enter it under the names to send. Do this for short ones too, such as `table`: a value with any name counts as a text when it is long or has several lines.

Somebody who approves a call in Enforra sees which tool it is, which file or address it is about and how long the texts are, but not the texts.

### A yes or a no about the texts

The plugin looks through the texts on your computer. It tells Enforra only yes or no, never what it found or where:

| Rules can ask for                        | Yes means                                                                          |
| :--------------------------------------- | :--------------------------------------------------------------------------------- |
| `context.content.contains_credentials`   | a password that is written as one, a private key, or a key of a well-known service |
| `context.content.contains_payment_card`  | a valid card number                                                                |
| `context.content.contains_bank_account`  | a valid IBAN                                                                       |
| `context.content.contains_government_id` | a US social security number, such as 123-45-6789                                   |

It knows the usual forms and can miss an unusual one. Under `context.message` are the same answers, because the rules for emails and chats in our Policy Library look there. `contains_secrets` always says the same as `contains_credentials`.

### What a script does

`python3 cleanup.py` shows a name, and not what happens. So the plugin reads the scripts that a command starts, on your computer. Enforra gets a yes or a no to the questions below, and a fingerprint that shows whether it is still the same script. No line of a script is sent. This is new in version 0.3. Code that stands in the command itself, as in `python3 -c "..."`, is a part of the command, and commands are sent as they are.

| Rules can ask for              | Yes means that the script                                                                                                                                                                                                                                                                                                                                                 |
| :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `context.script.deletes_data`  | deletes files, folders or tables, here or in the cloud, or empties a volume or a disk. What a build makes again, such as `dist` or `node_modules`, does not count. Neither do files under `/tmp`, files that end in `.log`, `.tmp`, `.pid` or `.sock`, and a temporary folder that the script has made itself                                                             |
| `context.script.reads_secrets` | opens a file with keys, such as `~/.ssh/id_ed25519` or `.env`, copies a folder that holds them, such as `~/.ssh` or the whole home folder, or takes all environment variables at once. One variable by its name does not count, and neither does loading a `.env` the usual way (`source .env`) or showing the variables on the screen, as many builds do (`env \| sort`) |
| `context.script.uses_network`  | talks to other computers                                                                                                                                                                                                                                                                                                                                                  |
| `context.script.hides_code`    | runs something that is not written in it: decoded, downloaded or put together while it runs. In a file that it imports, only decoded code counts                                                                                                                                                                                                                          |
| `context.script.not_read`      | could not be read. It is missing, no text or too large (more than 1 MB, or 2 MB for all scripts of a command), it lies on a network share, its path is only known while the command runs (`python3 $FILE`), the same command changes it first (`git pull && ./deploy.sh`), or the plugin does not know its language or cannot follow how it is written                    |

**What changes when you update to 0.3:**

- With **Auto-Approval**, a person is now asked about a command that ran before, when its script deletes, reads keys, hides something or could not be read. That includes programs of your own that are no text, such as `./my-tool`. A rule that allows exactly this command settles it.
- Without Auto-Approval, no decision changes until a rule asks for one of these answers. Under protection, a call stops when its script has changed after the check.

When a command starts no script, none of them is sent. With **Auto-Approval**, Enforra uses the answers by itself: a script that deletes, reads keys, hides something or could not be read waits for a person, and one that reads keys and also uses the network is stopped. That a script uses the network says nothing by itself.

**A script that changes after the check does not run.** Right before the command starts, the plugin looks again. If a script is another one by then, for example because it was changed while somebody decided about the approval, the call does not run. A project that only watches is never stopped. Three cases it cannot see: a script that it could not find in the first place, such as `python3 $FILE`, one that the command itself downloads, and one that an earlier part of the same command changes, as the tests could in `npm test && ./deploy.sh`.

**Any script counts, not only `cleanup.py`.** The plugin reads scripts for the shell, in Python, JavaScript, TypeScript, Ruby, Perl, PHP, PowerShell, Go, Java, Kotlin, Scala, Groovy, Swift, C#, Dart, Rust, Julia, Elixir, R, Lua and awk. It reads the code in notebooks, files with SQL that a command gives to a database program (`psql -f x.sql`), and the scripts that all of these start where their path is written there. A script in another language counts as not read. bash, sh and zsh read some lines differently. There, what any of them would do counts. Seven things to know:

- It looks for the usual ways to do something. A no means that it found nothing, and not that the script is safe. Somebody who wants to can write code that it does not see through, and it cannot know every harmless one: a script that removes a single old file counts as one that deletes. A rule for exactly this command that allows it settles that for Auto-Approval.
- It follows the variables of a script where their value is written there: `rm -rf "$OUT"` counts after `OUT=/data`, but not after `OUT=dist`. A value from outside, such as `$1`, always counts, and so does one that a file it loads could change (`. ./settings.sh`).
- It follows the files of your project that a script in Python, JavaScript or TypeScript imports, and looks at the functions and classes that the script uses. It does not look into packages, nor into what those files import in turn.
- It reads the line of `package.json` that `npm run build`, `pnpm build`, `yarn test` or `npm ci` starts. It does not look into what `make`, `pytest`, `pnpm --filter shop build` and other programs start by their own settings, nor into whole programs (`go run .`, `cargo run`).
- A file with functions that a script for the shell loads through a variable (`source "$DIR/lib.sh"`) is not looked into, because nobody can tell which of them the script uses. But the call does not run when such a file has changed since the check.
- A script that runs on another computer or in a container is looked into when the same file lies here, as in `ssh host 'bash -s' < x.sh` or `docker run -v "$PWD:/app" -w /app python:3 python job.py`. When it does not, nothing is said about it.
- After the last look, a few milliseconds pass until Claude Code starts the command, and longer when Claude Code still asks you itself. The plugin cannot watch the file in that time. Give the agent a user of its own that can delete little.

### See for yourself

Enter a file under "File that shows what was sent", or set `ENFORRA_SENT_LOG`. Now each request adds a line to it, with exactly what was sent. Look for a sentence from one of your files:

```bash
grep -c "a sentence from your file" ~/enforra-sent.jsonl   # 0
```

The API key is not in the file.

### The API key

It is kept by Claude Code: in the Keychain on a Mac, in `~/.claude/.credentials.json` on other systems. With this key somebody can ask Enforra for decisions. They cannot see or approve anything in your project.

## What is not checked

- What you do yourself: commands after `!`, and files you add with `@`.
- Tools with which Claude only talks to you or organises its own work, such as its to-do list. They are listed under `NOT_CHECKED` in [claude-code.mjs](plugin/hooks/claude-code.mjs).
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
| Texts to send                   | Names of arguments, such as `body, comment`. These texts are sent after all.                                                                                                           |
| More that stays here            | Names of arguments, such as `customer_name, iban`. It counts more than the setting above.                                                                                              |
| File that shows what was sent   | A full path, or one that begins with `~/`. Without it, `ENFORRA_SENT_LOG` is used.                                                                                                     |
| Address of Enforra              | Only for Enforra in your own cloud. Without it, `ENFORRA_API_BASE` is used.                                                                                                            |

Every check is one request to Enforra and counts as one action of your plan. To save actions, turn off "Check calls that only read". On a Mac and on Linux, Claude Code also searches with `find` and `grep` in `Bash`. Those calls are still checked.

Behind a company proxy, set `NODE_USE_ENV_PROXY=1` next to `HTTPS_PROXY`. Node.js 22.21 or 24 and newer understand it.

## Remove it

```bash
claude plugin uninstall enforra-guard
```

This also deletes the API key and everything else the plugin saved.

## For developers

The plugin is a few files without dependencies. [enforra.mjs](plugin/hooks/enforra.mjs) is the common part, [claude-code.mjs](plugin/hooks/claude-code.mjs) says what is special about Claude Code, and [codex.mjs](plugin/hooks/codex.mjs) does that for [Codex](CODEX.md). [scripts.mjs](plugin/hooks/scripts.mjs) looks into scripts and sends nothing. It was tested with Claude Code 2.1.332 and 2.1.333 on macOS and with 2.1.358 on Linux, in the terminal.

```bash
node --test test/*.test.mjs                                 # the hook, with a stand-in for Enforra
CLAUDE_BIN=$(which claude) node --test test/*.test.mjs      # also the real Claude Code, with a script instead of a model
claude plugin validate --strict ../.. && claude plugin validate --strict plugin
```
