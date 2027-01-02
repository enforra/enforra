# Guardrails for agent frameworks

Each folder shows one framework whose tools are checked by Enforra before they run. All of them run without an API key, with the packages from npm and PyPI.

| Framework                                           | Language | What is real in it                                                                 |
| :-------------------------------------------------- | :------- | :--------------------------------------------------------------------------------- |
| [LangGraph](langgraph-python/README.md)             | Python   | The graph, the `ToolNode` and the tool. A script takes the place of the model      |
| [LangGraph.js](langgraph-node/README.md)            | Node.js  | A graph with a `ToolNode` and a scripted model                                     |
| [OpenAI Agents SDK](openai-agents-python/README.md) | Python   | The agent, the `Runner` and the tool. A script takes the place of the model        |
| [OpenAI Agents SDK](openai-agents-node/README.md)   | Node.js  | The agent and a refund tool with a scripted model                                  |
| [CrewAI](crewai-python/README.md)                   | Python   | The crew, the agent and the tool. A script takes the place of the model            |
| [LlamaIndex](llamaindex-python/README.md)           | Python   | The agent and the tool. A script takes the place of the model                      |
| [Haystack](haystack-python/README.md)               | Python   | The agent and the tool. A script takes the place of the model                      |
| [Agno](agno-python/README.md)                       | Python   | The agent and the tool. A script takes the place of the model                      |
| [Google ADK](google-adk-python/README.md)           | Python   | The agent and the tool. A script takes the place of the model                      |
| [smolagents](smolagents-python/README.md)           | Python   | The agent and the tool. A script takes the place of the model                      |
| [MCP](mcp-python/README.md)                         | Python   | A local client calls a refund tool over standard input and output                  |
| [MCP](mcp-node/README.md)                           | Node.js  | The server and the client of the official SDK. A loop takes the place of the agent |
| [Vercel AI SDK](vercel-ai-sdk-node/README.md)       | Node.js  | The tools and `generateText`. A script takes the place of the model                |
| [AutoGen](autogen-python/README.md)                 | Python   | Only a pattern: it shows where the check goes, and does not install AutoGen        |

These are examples, not official integrations of the frameworks.

**Your framework is not here?** The check is the same everywhere: put it around what the tool does. The [Python SDK](../../packages/sdk-python/README.md) and the [Node.js SDK](../../packages/sdk-node/README.md) show how. We are glad about a pull request with an example.

## Cross-Framework Governance Demo

For a unified example running all frameworks simultaneously against a single policy file, see **[Cross-Framework Governance Demo](../demos/cross-framework-governance/)**. This demo shows one shared policy file enforcing the same decisions across Vercel AI SDK, LangGraph, and OpenAI Agents SDK style tool calls.
