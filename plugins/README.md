# Plugins for Enforra Cloud

These plugins connect an agent you already have to an account at [Enforra Cloud](https://enforra.com). There is a free plan. Enforra then checks every tool call before it runs: it allows the call, blocks it, or asks a person in Slack, in Microsoft Teams, by email or on a phone. You see everything the agent did in one place.

| Plugin                               | Install                                                       | For                                                         |
| :----------------------------------- | :------------------------------------------------------------ | :---------------------------------------------------------- |
| [claude-code](claude-code/README.md) | `/plugin install enforra-guard --marketplace enforra/enforra` | Claude Code                                                 |
| [python](python/README.md)           | `pip install enforra-guard`                                   | LangChain, CrewAI, OpenAI Agents SDK, any other Python code |
| [node](node/README.md)               | `npm install @enforra/guard`                                  | LangChain, OpenAI Agents SDK, any other Node.js code        |

## You do not want an account?

Then use the runtime in [packages](../packages). It works on your own computer, with rules in a file, and never calls a hosted service. The plugins are separate from it: nothing in `packages` needs them.

## What is sent

**Texts stay on your computer:** the body of an email, a message, a comment, the content of a file. In their place goes one line with the length and a fingerprint. Your tools get everything, as before.

Sent are the name of each tool and the arguments your rules have to read, such as names, addresses, amounts, paths and commands, and also the names and descriptions of the agent's tools. Never what a tool returned, your prompts or what the model says. Each README has the whole list, how to keep more to yourself, and how to see everything that was sent.

Without an answer from Enforra, a tool does not run. Only the plugin for Claude Code lets calls that only read go on, and says so.

## Grok Bot

The plugin for [Grok Bot](grok-bot/README.md) is different. Nothing of Enforra stands between the Bot and its tools there. Instead, the plugin gives the Bot a rule: ask Enforra before risky steps, and report afterwards. The Bot keeps to it because it was told to. Its README says how to add it and what Enforra sees.

## For contributors

The plugins are not part of the pnpm workspace, because the frameworks they are tested with are large. A script takes the place of the model, and a small stand-in takes the place of Enforra, so no test needs a key.

```bash
(cd plugins/node && npm install --no-package-lock && npm run typecheck && npm test && npm run build)
(cd plugins/python && python3 -m venv .venv && .venv/bin/pip install -q -e . pytest && .venv/bin/python -m pytest)
(cd plugins/claude-code && node --test test/*.test.mjs)
(cd plugins/grok-bot && node --test test/*.test.mjs)
```

With `langchain`, `crewai` or `openai-agents` in the Python environment, their tests run as well. We test the plugins against the real API before each release and copy them here. Pull requests are welcome: we carry the change over and name you in the commit.
