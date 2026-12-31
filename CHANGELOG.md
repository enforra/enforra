# Changelog

## Python 0.1.1 — unreleased

- `tool: "*"` stands for every tool, as in Node. In 0.1.0 on PyPI, such a rule was ignored, so a `block` rule did not block.
- A pattern such as `tool: "web.*"` is refused when the policy is loaded. Before, it was ignored without an error.

## Plugins 0.3.0 — 2026-12-30

- **A look into scripts.** `python3 cleanup.py` shows a name, and not what happens. The plugins now read the scripts that a command starts, on your computer, and answer yes or no: does it delete data, read keys, use the network, hide what it does, or could it not be read? No line of a script is sent. Code that stands in the command itself is sent with the command.
- They follow `npm run` and `python3 -m`, the files of your project that a script imports, and the scripts that it starts. They read bash, sh, zsh and PowerShell.
- **A script that changes after the check does not run.** The plugin looks again right before the command starts. What it cannot see then, such as a script that the command itself downloads, is listed in the [guide](plugins/claude-code/README.md#what-a-script-does). A project that only watches is never stopped.
- **A plugin for Codex**, in the same folder as the one for Claude Code. See `plugins/claude-code/CODEX.md`.
- In the packages for Python and Node.js, `command_folder` and `commandFolder` turn this on. Without them, no script is read.
- **Look at this when you use Auto-Approval.** A person is now asked about a command whose script deletes data, reads keys, hides something or could not be read. A rule that allows exactly this command settles it.

## Plugins 0.2.0 — 2026-12-26

- **Texts stay on your computer.** Enforra no longer gets the body of an email, a message, a comment or the content of a file, only its length and a fingerprint. Your tool gets everything, as before.
- The plugins look through these texts on your computer and say only yes or no: is there a password or a key, a card number, an IBAN or a US social security number? Rules can use that.
- New settings: `send` sends a text after all, `hide` keeps more to yourself, at any depth, and `ENFORRA_SENT_LOG` names a file that shows everything that was sent.
- **Look at your rules when you update.** A rule that would block or ask because of a word inside a text now asks a person every time. If a rule has to read an argument, name it in `send`.

## Plugins 0.1.0 — 2026-12-25

- `plugins/claude-code`: checks every tool call of Claude Code with Enforra Cloud
- `plugins/python` (`enforra-guard`): the same for LangChain, CrewAI, the OpenAI Agents SDK and any other Python code
- `plugins/node` (`@enforra/guard`): the same for LangChain, the OpenAI Agents SDK and any other Node.js code
- `plugins/grok-bot`: adds Enforra to Grok Bot, with the rule that tells the Bot to ask before risky steps and to report what it did
- `enforra-guard` 0.1.1: works on a Mac whose Python has no certificates of its own, as Python from python.org

## 0.1.0 — 2026-05-14

Initial open source release candidate.

- policy-core: policy loading, evaluation, grouped conditions, priority ordering, and decision trace
- policy-simulator: local policy test case runner
- sdk-node: `enforceToolCall` wrapper for agent tool callbacks
- local-audit: JSONL audit logging with redaction and optional hash-chain integrity
- examples: support refund, OpenAI-style wrapper, MCP-style policy, approval evidence, audit integrity, and benchmarks
- docs: threat model, SDK reference, policy testing, audit behavior, benchmarks, and architecture notes
