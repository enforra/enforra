/**
 * OpenAI Agents SDK: checks every function tool and every MCP tool of an agent.
 *
 *     import { protect } from '@enforra/guard/openai-agents';
 *
 *     const agent = protect(new Agent({ name: 'Support', tools: [issueRefund] }), { agentKey: 'support-agent' });
 *
 * It also covers the agents this one hands off to. Call it last, when the agents have all their tools.
 * Needs @openai/agents 0.14 or newer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  Agent,
  invokeFunctionTool,
  type AgentInputItem,
  type FunctionTool,
  type Handoff,
  type MCPServer,
  type RunContext,
  type Tool
} from "@openai/agents";
import { Blocked, Guard, refuseUnchecked, type Args, type GuardOptions } from "./guard.js";
import type { Conversation } from "./request.js";

export type ProtectOptions = GuardOptions & {
  /** Names of tools you want to use although nobody can check them, such as the web search OpenAI runs itself. */
  unchecked?: readonly string[];
};

type AnyAgent = Agent<any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- the SDK's own wildcard
type AnyFunctionTool = FunctionTool<any, any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Changes the agent itself and returns it. */
export function protect<Protected extends AnyAgent>(
  agent: Protected,
  options: ProtectOptions = {}
): Protected {
  const { unchecked, ...settings } = options;
  const guard = new Guard(settings);
  const team = teamOf(agent);
  refuseUnchecked(team.flatMap(notCheckable), unchecked);
  for (const member of team) {
    if (settings.secondLook) listen(member);
    member.tools = member.tools.map((tool) =>
      isCheckable(tool) ? guardedTool(tool, member, guard) : tool
    );
    for (const server of member.mcpServers) guardServer(server, guard);
  }
  return agent;
}

/** The agent and every agent it can hand off to. */
function teamOf(agent: AnyAgent): AnyAgent[] {
  const team = new Set([agent]);
  for (const member of team) {
    // a Set also visits what is added on the way
    for (const partner of member.handoffs)
      team.add(partner instanceof Agent ? partner : (partner as Handoff).agent);
  }
  return [...team];
}

function isCheckable(tool: Tool): tool is AnyFunctionTool {
  return tool.type === "function" && !isAgentTool(tool);
}

/** What asTool() returns has on() for the events of that agent. The agent behind it cannot be reached from here. */
function isAgentTool(tool: object): boolean {
  return "on" in tool;
}

/** Names of what runs without passing through a function tool or an MCP server of this agent. */
function notCheckable(member: AnyAgent): string[] {
  const names = member.tools.filter((tool) => !isCheckable(tool)).map((tool) => tool.name);
  return "capabilities" in member ? [member.name, ...names] : names; // a SandboxAgent makes more tools for itself later
}

// The conversation, for the second look ------------------------------------------------------------------------------

type Heard = { asked: string[]; answers: { tool: string; text: string }[] };
/** One run, with everything that happens inside of it. `first` is the agent that speaks with the user, and the others are tools of it. */
type Run = { first: Heard; byAgent: Map<AnyAgent, Heard>; openAgentTools: number };

/** An agent and the agents that are its tools share the `usage` of the run. */
const runs = new WeakMap<object, Run>();
/** An MCP server does not learn for which agent it works. */
const agentOfThisCall = new AsyncLocalStorage<{ context: RunContext<unknown>; member: AnyAgent }>();
const listening = new WeakSet<AnyAgent>();

function listen(member: AnyAgent): void {
  if (listening.has(member)) return;
  listening.add(member);
  // Comes when an agent begins, and after each handoff, with everything that was said until then.
  member.on("agent_start", (context, _agent, items) => {
    const heard = read(items ?? []);
    const run = runs.get(context.usage);
    if (run === undefined || run.openAgentTools === 0) {
      runs.set(context.usage, {
        first: heard,
        byAgent: new Map([[member, heard]]),
        openAgentTools: 0
      });
      return;
    }
    const before = run.byAgent.get(member); // the same tool, a second time or twice at once
    run.byAgent.set(
      member,
      before
        ? {
            asked: [...before.asked, ...heard.asked],
            answers: [...before.answers, ...heard.answers]
          }
        : heard
    );
  });
  member.on("agent_tool_start", (context, tool) => {
    const run = runs.get(context.usage);
    if (run && isAgentTool(tool)) run.openAgentTools += 1;
    agentOfThisCall.enterWith({ context, member });
  });
  member.on("agent_tool_end", (context, tool, result) => {
    const run = runs.get(context.usage);
    if (run && isAgentTool(tool)) run.openAgentTools = Math.max(0, run.openAgentTools - 1);
    run?.byAgent.get(member)?.answers.push({ tool: tool.name, text: String(result) });
  });
}

function read(items: readonly AgentInputItem[]): Heard {
  const heard: Heard = { asked: [], answers: [] };
  for (const item of items) {
    if ("role" in item && item.role === "user") heard.asked.push(textOf(item.content));
    else if (item.type === "function_call_result")
      heard.answers.push({ tool: item.name, text: textOf(item.output) });
    else if ("output" in item && item.output !== undefined)
      heard.answers.push({
        tool: "name" in item ? String(item.name) : String(item.type),
        text: textOf(item.output)
      });
  }
  return heard;
}

/** A text, a part with a text, or a list of parts. Pictures and files are left out. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map(textOf)
      .filter((text) => text !== "")
      .join("\n");
  return isRecord(content) && typeof content.text === "string" ? content.text : "";
}

/**
 * What the user wrote, and what the tools have answered. An agent that is a tool of another one hears only that one, and its words
 * can come out of an email. So they count as something that was read, after everything that the other agent has read itself.
 */
function conversationOf(
  context: RunContext<unknown> | undefined,
  member: AnyAgent | undefined
): { conversation?: Conversation } {
  const run = context && runs.get(context.usage);
  const own = member && run?.byAgent.get(member);
  if (own === undefined) return {};
  if (own === run?.first) return { conversation: own };
  const told = own.asked.map((text) => ({ tool: "the agent that called this one", text }));
  return {
    conversation: {
      asked: run?.first.asked ?? [],
      answers: [...(run?.first.answers ?? []), ...told, ...own.answers]
    }
  };
}

// Function tools -----------------------------------------------------------------------------------------------------

const originals = new WeakMap<object, AnyFunctionTool>();

/** A copy of the tool that asks Enforra first. */
function guardedTool(tool: AnyFunctionTool, member: AnyAgent, guard: Guard): AnyFunctionTool {
  const original = originals.get(tool) ?? tool;
  guard.register([
    {
      name: original.name,
      description: original.description,
      inputSchema: original.parameters as Args,
      system: "openai"
    }
  ]);

  const invoke: AnyFunctionTool["invoke"] = async (runContext, input, details) => {
    try {
      const args = parse(input);
      return await guard.run(
        original.name,
        args,
        (effective) =>
          invokeFunctionTool({
            tool: original,
            runContext,
            input: effective === args ? input : JSON.stringify(effective),
            details
          }),
        {
          context: { sub_agent: member.name },
          signal: details?.signal,
          failure: failureOf(original.name),
          ...conversationOf(runContext, member)
        }
      );
    } catch (error) {
      // A tool that promises a certain output cannot answer with a sentence, so there the run ends with the reason.
      if (error instanceof Blocked && !original.outputSchema) return error.message;
      throw error;
    }
  };

  // The SDK keeps on this function from which MCP server a tool is, and finds mcpConfig.toolNeedsApproval with it.
  for (const key of Object.getOwnPropertySymbols(original.invoke)) {
    Object.defineProperty(
      invoke,
      key,
      Object.getOwnPropertyDescriptor(original.invoke, key) as PropertyDescriptor
    );
  }

  const guarded = Object.create(Object.getPrototypeOf(original), {
    ...Object.getOwnPropertyDescriptors(original),
    invoke: { value: invoke, enumerable: true, writable: true, configurable: true },
    needsApproval: {
      value: asksAsBefore(original),
      enumerable: true,
      writable: true,
      configurable: true
    },
    // The time a person takes to answer is not the tool's. invokeFunctionTool() above keeps the limit of the original.
    timeoutMs: { value: undefined, enumerable: true, writable: true, configurable: true }
  }) as AnyFunctionTool;
  originals.set(guarded, original);
  return guarded;
}

/**
 * Your own `needsApproval` of the SDK. It gets the arguments as the tool would, and the SDK only fills in what was left
 * out when it knows the `invoke` of the tool. The SDK's own function for "always" and "never" looks at no arguments.
 */
function asksAsBefore(original: AnyFunctionTool): AnyFunctionTool["needsApproval"] {
  const { needsApproval, parameters } = original;
  if (needsApproval.length === 0) return needsApproval;
  return (context, input, ...more) =>
    needsApproval.call(original, context, withDefaults(parameters, input), ...more);
}

/** An argument that was left out has the value that the tool would get. */
function withDefaults(schema: unknown, value: unknown): unknown {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) return value.map((item) => withDefaults(schema.items, item));
  if (!isRecord(value) || !isRecord(schema.properties)) return value;
  const filled = { ...value };
  for (const [name, inner] of Object.entries(schema.properties)) {
    if (filled[name] !== undefined) filled[name] = withDefaults(inner, filled[name]);
    else if (isRecord(inner) && "default" in inner) filled[name] = structuredClone(inner.default);
  }
  return filled;
}

function isRecord(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(input: string): Args {
  try {
    const args: unknown = JSON.parse(input || "{}");
    if (typeof args === "object" && args !== null && !Array.isArray(args)) return args as Args;
  } catch {
    // The same answer as for JSON that is not an object.
  }
  throw new Blocked("the arguments are not a JSON object, so they could not be checked.");
}

/** The SDK turns errors and timeouts of a tool into these texts. */
function failureOf(toolName: string): (result: unknown) => string | undefined {
  const texts = ["An error occurred while running the tool", `Tool '${toolName}' timed out after`];
  return (result) =>
    typeof result === "string" && texts.some((text) => result.startsWith(text))
      ? "ToolError"
      : undefined;
}

// MCP tools ----------------------------------------------------------------------------------------------------------

const guardedServers = new WeakMap<
  MCPServer,
  { guard: Guard; server: Pick<MCPServer, "callTool" | "callToolResult" | "listTools"> }
>();

/** The callTool() of the SDK calls callToolResult(). That is one call, and it was checked already. */
const checked = new AsyncLocalStorage<{
  server: MCPServer;
  toolName: string;
  args: Args | null;
  isUsed: boolean;
}>();

/** Every call of an MCP tool goes through callTool() or callToolResult() of its server. */
function guardServer(server: MCPServer, guard: Guard): void {
  const earlier = guardedServers.get(server);
  if (earlier && earlier.guard.agentKey !== guard.agentKey) {
    throw new Error(
      `The MCP server ${server.name} already belongs to ${earlier.guard.agentKey}. ` +
        "Give each agent its own object."
    );
  }
  const original = earlier?.server ?? {
    callTool: server.callTool.bind(server),
    callToolResult: server.callToolResult?.bind(server),
    listTools: server.listTools.bind(server)
  };
  guardedServers.set(server, { guard, server: original });
  const name = guard.nameOfServer(server.name);

  /** `blocked` is what a server answers when a tool did not work. The model gets the text and can go on. */
  async function ask<Result>(
    toolName: string,
    args: Args | null,
    call: (args: Args | null) => Promise<Result>,
    signal: AbortSignal | undefined,
    blocked: (text: string) => Result
  ): Promise<Result> {
    try {
      return await guard.run(toolName, args ?? {}, (effective) => call(args && effective), {
        context: { mcp_server_key: name, mcp_server_name: name, mcp_tool: toolName.slice(0, 256) },
        signal,
        failure: (result) =>
          typeof result === "object" && result !== null && "isError" in result && result.isError
            ? "ToolError"
            : undefined,
        ...conversationOf(agentOfThisCall.getStore()?.context, agentOfThisCall.getStore()?.member)
      });
    } catch (error) {
      if (error instanceof Blocked) return blocked(error.message);
      throw error;
    }
  }

  server.callTool = (toolName, args, ...more) =>
    ask(
      toolName,
      args,
      (effective) =>
        checked.run({ server, toolName, args: effective, isUsed: false }, () =>
          original.callTool(toolName, effective, ...more)
        ),
      more[1]?.signal,
      (text) => [{ type: "text", text }]
    );
  const { callToolResult } = original;
  if (callToolResult) {
    server.callToolResult = (toolName, args, ...more) => {
      const call = checked.getStore();
      if (
        call?.isUsed === false &&
        call.server === server &&
        call.toolName === toolName &&
        isDeepStrictEqual(call.args, args)
      ) {
        call.isUsed = true;
        return callToolResult(toolName, args, ...more);
      }
      return ask(
        toolName,
        args,
        (effective) => callToolResult(toolName, effective, ...more),
        more[1]?.signal,
        (text) => ({ content: [{ type: "text", text }], isError: true })
      );
    };
  }
  server.listTools = async () => {
    const tools = await original.listTools();
    guard.register(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as Args | undefined,
        system: name
      })),
      { watch: true }
    );
    return tools;
  };
}
