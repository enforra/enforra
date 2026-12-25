# @enforra/guard

[Enforra](https://enforra.com) checks every tool call of your AI agent before it runs. It can allow the call, block it, or ask a person. This package connects an agent you already have, with one or two lines.

It works with LangChain and the OpenAI Agents SDK, and with any other Node.js code. It needs Node.js 20 and no other packages. TypeScript types are included.

## Start in two minutes

```bash
npm install @enforra/guard
export ENFORRA_API_KEY=enf_cloud_...   # from your project in Enforra, under API Keys
```

Then add the lines for your framework. `support-agent` is the name your agent gets in Enforra. Pick any, and keep it.

### LangChain

```ts
import { enforraMiddleware } from "@enforra/guard/langchain";

const agent = createAgent({
  model,
  tools,
  middleware: [enforraMiddleware({ agentKey: "support-agent" })]
});
```

Put it last if you have more middleware. Then it sees each call exactly as the tool gets it.

### OpenAI Agents SDK

```ts
import { protect } from "@enforra/guard/openai-agents";

const agent = protect(new Agent({ name: "Support", tools: [issueRefund] }), {
  agentKey: "support-agent"
});
```

This also covers the tools of MCP servers, and the agents this one hands off to. Call it last, when the agents have all their tools.

### Anything else

```ts
import { Blocked, Guard } from "@enforra/guard";

const guard = new Guard({ agentKey: "support-agent" });
guard.register([{ name: "issue_refund", description: "Refund a payment to a customer." }]);
try {
  const result = await guard.run("issue_refund", { amount: 75 }, (args) => issueRefund(args));
} catch (error) {
  if (!(error instanceof Blocked)) throw error;
  console.log(error.message); // Blocked by Enforra: Refunds over $50 need a manager.
}
```

Run your agent once. The call shows up in Enforra under Activity.

## What happens to a tool call

| Enforra            | Your agent                                                                                                                                                            |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| allows it          | The tool runs.                                                                                                                                                        |
| limits an argument | The tool runs with the new value, such as a smaller amount.                                                                                                           |
| blocks it          | The tool does not run. The model gets the reason and can go on without it.                                                                                            |
| wants an approval  | The call waits until somebody answers in Enforra, 10 minutes at most. After a yes the tool runs once, with exactly the approved arguments. Otherwise it does not run. |
| does not answer    | The tool does not run, and the reason says what is wrong.                                                                                                             |

Errors of your tools and several calls at once work as they did before. When you cancel a run, it also stops waiting for the approval.

## Watching first, then protecting

A new project only watches (Observe). You see what your agent does, and Enforra stops nothing, except where you set a single rule to Enforce. One thing is the same in both modes: without an answer from Enforra, a tool does not run.

When you switch the project to Enforce:

- A tool runs when one of your rules allows it. A rule with the name of the tool is enough. Without a rule the tool is blocked.
- Rules can also be about a kind of action, such as every email. They work for the tools that Enforra understands, so clear names and descriptions help: "Send an email to a customer" is better than "Tool 7".
- When you change a tool so that it does something else, sends somewhere new, asks for a secret or shows approvers less, Enforra stops it. An owner or admin can allow the new version on the page of the agent. Other words for the same thing change nothing.

Every check is one request to Enforra and counts as one action of your plan. When the actions of the month are used up, every call stops in Enforce mode. While you only watch, your agent goes on, but Enforra neither checks nor records its calls. The package says so once.

## What is sent to Enforra, and what is not

Sent: the name and arguments of each tool call, the name of the agent, and the names, descriptions and parameters of its tools. For an approved call also whether it worked, and the type of the error if it did not.

Never sent: what a tool returned, the text of an error, your prompts and what the model says.

Some arguments should stay with you? Name them. Enforra then gets their length and a fingerprint instead of the value.

```ts
enforraMiddleware({ agentKey: "support-agent", hide: ["message", "attachment"] });
```

## Settings

Pass them to `enforraMiddleware`, `protect` or `new Guard`, or set the variable.

|                          | Variable                        |                                                             |
| :----------------------- | :------------------------------ | :---------------------------------------------------------- |
| `agentKey`               | `ENFORRA_AGENT_KEY`             | the name of the agent                                       |
| `apiKey`                 | `ENFORRA_API_KEY`               |                                                             |
| `environment`            | `ENFORRA_AGENT_ENVIRONMENT`     | `development` unless you say otherwise                      |
| `approvalTimeoutSeconds` | `ENFORRA_APPROVAL_WAIT_SECONDS` | how long to wait for a person, 600 unless you say otherwise |
| `apiBase`                | `ENFORRA_API_BASE`              | only for Enforra in your own cloud                          |
| `context`                |                                 | facts your rules can look at, such as `{ team: 'billing' }` |
| `hide`                   |                                 | arguments whose value stays with you                        |

What the package has to say goes to `console.warn`. Behind a company proxy, set `NODE_USE_ENV_PROXY=1` next to `HTTPS_PROXY`. Node.js 22.21 or 24 and newer understand it.

## What it cannot check

- Tools that the model provider runs on its own servers, such as web search. An agent with such a tool does not start, until you remove it or say that you know: `unchecked: ['web_search']`.
- OpenAI: the tools for a shell, a computer and patches, and `SandboxAgent`. The same rule applies. Realtime agents were not tested.
- OpenAI: an agent you turned into a tool with `asTool()`. Its own tools are out of reach from outside, so call `protect` on that agent first, then name the tool in `unchecked` of the other one.
- Arguments of more than about 120 KB. Such a call is blocked.

LangChain only: errors of your tools go to the model as a message, as they do without middleware. If another middleware has to see the error itself, such as `toolRetryMiddleware`, set `throwToolErrors: true`.

## Versions

|                   | Works with                          | Tested with       |
| :---------------- | :---------------------------------- | :---------------- |
| LangChain         | `langchain` 1.0.1 or newer, below 2 | 1.0.1 and 1.6.14  |
| OpenAI Agents SDK | `@openai/agents` 0.14 or newer      | 0.14.0 and 0.25.0 |

A framework is only loaded when you import its adapter. `import` and `require` both work.

## Remove it

Delete the lines you added, then `npm uninstall @enforra/guard`. Your tools were not changed.

## For developers

The steps around a call come from the Enforra SDK. The parts it needs are in [sdk.ts](src/sdk.ts).

```bash
npm install
npm run typecheck && npm test && npm run build
```
