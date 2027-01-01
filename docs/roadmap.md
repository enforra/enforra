# Roadmap

This roadmap covers the open source local runtime core.

## Completed

- [x] Recursive audit redaction
- [x] Fail-closed policy enforcement
- [x] Policy simulation and testing
- [x] Optional audit hash-chain integrity (tamper-evident)
- [x] Framework integration examples (LangGraph, OpenAI Agents SDK, CrewAI, Vercel AI SDK, MCP)
- [x] Published to npm (@enforra/sdk-node, @enforra/mcp, @enforra/cli) and PyPI (enforra)
- [x] `init`, `report` and `drift` in the CLI
- [x] Cross-framework demo: one policy file enforced identically across LangGraph, OpenAI Agents SDK, and Vercel AI SDK
- [x] Policy packs for coding agents, support, MCP servers, databases, email, Slack, GitHub and payments, each with test cases for `npx @enforra/cli test`
- [x] Observe mode: see what a policy would stop before it stops anything

## Near-term

- [ ] More policy condition operators
- [ ] More policy packs: files, package installs, browsers, calendars, CRM and servers
- [ ] Larger benchmark corpus and filesystem audit measurements

## Standard layer

The goal for this OSS core is to become the default way teams define, test, reuse, and prove controls for agent tool calls across any framework or harness.

- [ ] Policy pack registry: community-contributed packs for common agent actions
- [ ] Agent and tool inventory format: structured way to declare what tools an agent can call and what policies apply
- [ ] Multi-agent traceability: chain view across agent handoffs for debugging and evidence
- [ ] MCP tool catalog: policy boundaries and decision traces per MCP tool

## Out of scope for this repository

Hosted API, cloud dashboard, hosted audit retention, team approvals, RBAC, SSO, Slack or email approval flows, compliance reports, and remote tool execution are not part of this OSS core.
