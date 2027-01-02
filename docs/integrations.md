# Integrations

Enforra wraps tool execution in common AI agent framework patterns. The core integration pattern is the same across all frameworks: Enforra evaluates a local YAML policy **before** the tool callback runs and returns one of four decisions: `allow`, `block`, `require_approval`, or `log_only`.

These are integration examples and patterns, not hosted proxies or certified framework partnerships.

## Packages

| Language | Package             | Install                         |
| -------- | ------------------- | ------------------------------- |
| Python   | `enforra`           | `pip install enforra`           |
| Node.js  | `@enforra/sdk-node` | `npm install @enforra/sdk-node` |
| MCP      | `@enforra/mcp`      | `npm install @enforra/mcp`      |
| CLI      | `@enforra/cli`      | `npx @enforra/cli`              |

## Framework Integrations & Wrapper Patterns

Each guide says how to add Enforra to your own code. Each example runs without an API key. For copyable starter projects, see [templates/](../templates).

| Framework                         | Guide                                  | Example                                                            | Packages of the framework in it                                |
| :-------------------------------- | :------------------------------------- | :----------------------------------------------------------------- | :------------------------------------------------------------- |
| **LangGraph** (Python)            | [Guide](integrations/langgraph.md)     | [Example](../examples/integrations/langgraph-python/README.md)     | `langgraph`, `langchain-core`                                  |
| **LangGraph.js** (Node.js)        |                                        | [Example](../examples/integrations/langgraph-node/README.md)       | `@langchain/langgraph`, `@langchain/core`                      |
| **OpenAI Agents SDK** (Python)    | [Guide](integrations/openai-agents.md) | [Example](../examples/integrations/openai-agents-python/README.md) | `openai-agents`                                                |
| **OpenAI Agents SDK** (Node.js)   |                                        | [Example](../examples/integrations/openai-agents-node/README.md)   | `@openai/agents`                                               |
| **CrewAI** (Python)               | [Guide](integrations/crewai.md)        | [Example](../examples/integrations/crewai-python/README.md)        | `crewai`                                                       |
| **LlamaIndex** (Python)           |                                        | [Example](../examples/integrations/llamaindex-python/README.md)    | `llama-index-core`                                             |
| **Haystack** (Python)             |                                        | [Example](../examples/integrations/haystack-python/README.md)      | `haystack-ai`                                                  |
| **Agno** (Python)                 |                                        | [Example](../examples/integrations/agno-python/README.md)          | `agno`                                                         |
| **Google ADK** (Python)           |                                        | [Example](../examples/integrations/google-adk-python/README.md)    | `google-adk`                                                   |
| **smolagents** (Python)           |                                        | [Example](../examples/integrations/smolagents-python/README.md)    | `smolagents`                                                   |
| **MCP** (Python)                  |                                        | [Example](../examples/integrations/mcp-python/README.md)           | `mcp`                                                          |
| **MCP** (Node.js)                 | [Guide](mcp.md)                        | [Example](../examples/integrations/mcp-node/README.md)             | `@modelcontextprotocol/server`, `@modelcontextprotocol/client` |
| **Vercel AI SDK** (Node.js)       | [Guide](integrations/vercel-ai-sdk.md) | [Example](../examples/integrations/vercel-ai-sdk-node/README.md)   | `ai`                                                           |
| **AutoGen** (Python)              | [Guide](integrations/autogen.md)       | [Pattern](../examples/integrations/autogen-python/README.md)       | none, it only shows where the check goes                       |
| **Three of them with one policy** |                                        | [Demo](../examples/demos/cross-framework-governance/README.md)     | `ai`, `langgraph`, `openai-agents`                             |

## Cross-Framework Governance

For a complete demonstration of Enforra's consistency, see the [Cross-Framework Governance Demo](../examples/demos/cross-framework-governance/README.md). This demo shows how one shared policy file enforces the same decisions across Vercel AI SDK, LangGraph, and OpenAI Agents SDK style tool calls.

## How It Works

```
Agent Framework → Plans tool call → Enforra evaluates policy → allow/block/require_approval/log_only → Tool callback runs (or not)
```

Enforra does not replace your agent framework. It sits inside your tool function and decides whether the side-effect callback should run.

## Local-First

All examples run locally without Enforra Cloud. They use local YAML policies and write local JSONL audit logs.

Enforra Cloud is optional and separate. It provides team workflows, dashboards, hosted audit retention, approvals, rollout controls, analytics, and organization-level management.

The [plugins](../plugins/README.md) connect an agent to an Enforra Cloud account:

| Plugin                                                                      | Install                                                       |
| :-------------------------------------------------------------------------- | :------------------------------------------------------------ |
| [Claude Code](../plugins/claude-code/README.md)                             | `/plugin install enforra-guard --marketplace enforra/enforra` |
| [Python](../plugins/python/README.md): LangChain, CrewAI, OpenAI Agents SDK | `pip install enforra-guard`                                   |
| [Node.js](../plugins/node/README.md): LangChain, OpenAI Agents SDK          | `npm install @enforra/guard`                                  |

There is also a plugin for [Grok Bot](../plugins/grok-bot/README.md). It gives the Bot a rule to ask Enforra before risky steps. The Bot keeps to it because it was told to.

## Policy Testing

You can validate policies locally using the CLI:

```bash
npx @enforra/cli test --policy policy.yaml --cases policy-cases.yaml
```
