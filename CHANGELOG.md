# Changelog

## Plugins 0.1.0 — 2026-12-25

- `plugins/claude-code`: checks every tool call of Claude Code with Enforra Cloud
- `plugins/python` (`enforra-guard`): the same for LangChain, CrewAI, the OpenAI Agents SDK and any other Python code
- `plugins/node` (`@enforra/guard`): the same for LangChain, the OpenAI Agents SDK and any other Node.js code

## 0.1.0 — 2026-05-14

Initial open source release candidate.

- policy-core: policy loading, evaluation, grouped conditions, priority ordering, and decision trace
- policy-simulator: local policy test case runner
- sdk-node: `enforceToolCall` wrapper for agent tool callbacks
- local-audit: JSONL audit logging with redaction and optional hash-chain integrity
- examples: support refund, OpenAI-style wrapper, MCP-style policy, approval evidence, audit integrity, and benchmarks
- docs: threat model, SDK reference, policy testing, audit behavior, benchmarks, and architecture notes
