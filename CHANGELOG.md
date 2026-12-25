# Changelog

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
