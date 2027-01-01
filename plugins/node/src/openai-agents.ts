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
import {
  Blocked,
  Guard,
  refuseUnchecked,
  warnAboutTheCallerOf,
  type Args,
  type GuardOptions
} from "./guard.js";
import { MAYBE_USED, NOT_SHOWN, UNHEARD, withItsCaller, type Conversation } from "./request.js";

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
  const hears = settings.secondLook !== undefined;
  const team = teamOf(agent);
  refuseUnchecked(team.flatMap(notCheckable), unchecked);
  for (const member of team) {
    if (hears) listen(member, guard.agentKey);
    else if (member.tools.some(isAgentTool)) noteCalls(member); // that agent can have a second look, and has to know that it was called
    member.tools = member.tools.map((tool) =>
      isCheckable(tool) ? guardedTool(tool, member, guard, hears) : tool
    );
    for (const server of member.mcpServers) guardServer(server, guard, hears);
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

/** One call of a tool, with what the agent had heard that made it. */
type Call = { conversation: Conversation; isOfAnAgent: boolean; isOpen: boolean };

/** What an agent, and those that take over from it, have heard so far. */
type Heard = {
  asked: string[];
  answers: { tool: string; text: string }[];
  /** The call that has started it, when it is a tool of another agent. */
  call: Call | undefined;
  /** Who takes over next, after a handoff. */
  next?: AnyAgent | undefined;
};

/** What each agent of a run has heard. An agent and the agents that are its tools share the `usage` of the run. */
const runs = new WeakMap<object, Map<AnyAgent, Heard>>();
/** The call that is running here. An MCP server and an agent that is a tool do not learn that from the SDK. */
const calls = new AsyncLocalStorage<Call>();
const noting = new WeakSet<AnyAgent>();
const listening = new WeakSet<AnyAgent>();

function noteCalls(member: AnyAgent): void {
  if (noting.has(member)) return;
  noting.add(member);
  member.on("agent_tool_start", (context, tool) => {
    calls.enterWith({
      conversation: conversationOf(context, member),
      isOfAnAgent: isAgentTool(tool),
      isOpen: true
    });
  });
  member.on("agent_tool_end", () => {
    const call = calls.getStore();
    if (call) call.isOpen = false; // what the SDK does after it may still find it here
  });
}

function listen(member: AnyAgent, agentKey: string): void {
  noteCalls(member);
  if (listening.has(member)) return;
  listening.add(member);
  member.on("agent_start", (context, _agent, items) => {
    const agents = runs.get(context.usage) ?? new Map<AnyAgent, Heard>();
    runs.set(context.usage, agents);
    let heard = agents.get(member);
    // It goes on after a handoff, and when two calls use the same agent at once. Everything else is a new conversation.
    if (heard === undefined || (heard.next !== member && heard.call?.isOpen !== true)) {
      const call = calls.getStore();
      heard = { asked: [], answers: [], call: call?.isOpen && call.isOfAnAgent ? call : undefined };
      agents.set(member, heard);
      if (heard.call?.conversation === UNHEARD) warnAboutTheCallerOf(agentKey);
    }
    heard.next = undefined;
    hear(heard, items ?? []);
    // Their results come back inside of the model's answer, and the SDK has no event for that.
    for (const tool of member.tools) if (isHosted(tool)) note(heard, tool.name, MAYBE_USED);
  });
  member.on("agent_handoff", (context, next) => {
    const agents = runs.get(context.usage);
    const heard = agents?.get(member);
    if (heard === undefined) return;
    heard.next = next;
    agents?.set(next, heard);
  });
  member.on("agent_tool_end", (context, tool, result) => {
    const heard = runs.get(context.usage)?.get(member);
    if (heard) note(heard, tool.name, textOfResult(partsIn(tool, result)));
  });
}

/** What the model provider runs on its own servers. */
const isHosted = (tool: Tool): boolean =>
  tool.type === "hosted_tool" || (tool.type === "shell" && tool.shell === undefined);

/** What the user wrote, and what the agent has read, with everything that was heard above it. */
function conversationOf(context: RunContext<unknown> | undefined, member: AnyAgent): Conversation {
  const heard = context && runs.get(context.usage)?.get(member);
  return heard
    ? withItsCaller(
        { asked: [...heard.asked], answers: [...heard.answers] },
        heard.call?.conversation
      )
    : UNHEARD;
}

/**
 * Each text once, at the place where it came last: after a handoff, the SDK shows everything again, or only what is new when OpenAI
 * keeps the conversation.
 */
function note({ answers }: Heard, tool: string, text: string): void {
  const before = answers.findIndex((answer) => answer.tool === tool && answer.text === text);
  if (before >= 0) answers.splice(before, 1);
  if (text !== "") answers.push({ tool, text });
}

/** The same for what the user wrote. After "Refund it", "Stop" and "Refund it", the user wants the refund. */
function noteWish({ asked }: Heard, text: string): void {
  const before = asked.indexOf(text);
  if (before >= 0) asked.splice(before, 1);
  asked.push(text);
}

/** What these have found stands in none of the items, or only when you ask OpenAI for it. */
const SEEN_BY_THE_MODEL_ONLY =
  /^(?:web_search_call|file_search_call|code_interpreter_call|compaction)$/u;

function hear(heard: Heard, items: readonly AgentInputItem[]): void {
  for (const item of items) {
    const { output, providerData: more } = item as {
      output?: unknown;
      providerData?: Record<string, unknown>;
    };
    const name = "name" in item ? String(item.name) : String(item.type);
    if ("role" in item) {
      if (item.role === "user") noteWish(heard, textOf(item.content));
    } else if (item.type === "function_call_result") {
      note(heard, name, textOfResult(output));
    } else if (name !== "image_generation_call") {
      // its output is the picture
      const result = [output, more?.outputs, more?.results, more?.error].find(
        (one) => one !== undefined && one !== null && one !== ""
      );
      const tool =
        typeof more?.name === "string"
          ? more.name
          : name.replace(/_(?:output|result)$/u, "").replace(/_call$/u, "");
      if (result !== undefined || SEEN_BY_THE_MODEL_ONLY.test(name))
        note(heard, tool, textOfResult(result));
    }
  }
}

/** A text, or a list of parts. `instead` stands for a part without one, such as a picture. */
function textOf(content: unknown, instead = ""): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) => textOf(part, instead))
      .filter((text) => text !== "")
      .join("\n");
  const texts = isRecord(content)
    ? [content.text, content.logs, content.stdout, content.stderr].filter(
        (text) => typeof text === "string"
      )
    : [];
  return texts.length === 0 ? instead : texts.filter((text) => text !== "").join("\n");
}

/** Several records in one answer stay records, as MCP writes them. */
function textOfResult(result: unknown): string {
  const texts = Array.isArray(result)
    ? result.map((part) => (isRecord(part) ? part.text : undefined))
    : [];
  const areTexts = texts.length > 1 && texts.every((text) => typeof text === "string");
  return areTexts && texts.some((text) => /^\s*[[{]/u.test(text))
    ? JSON.stringify(texts.map((text) => ({ type: "text", text })))
    : textOf(result, NOT_SHOWN);
}

/** The event at the end of a tool has a text where the conversation has parts: a screenshot as it is, and everything else as JSON. */
function partsIn(tool: Tool, result: string): unknown {
  if (tool.type === "computer") return result === "" ? "" : undefined;
  if (!/^\s*[[{]/u.test(result)) return result;
  try {
    const value: unknown = JSON.parse(result);
    const parts: unknown[] = Array.isArray(value) ? value : [value];
    return tool.type === "shell" || (parts.length > 0 && parts.every(isPart)) ? parts : result;
  } catch {
    return result;
  }
}

/** As the SDK tells them from a record of your tool, which can have a `type` as well. */
function isPart(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const has = (...names: string[]): boolean => names.some((name) => value[name] !== undefined);
  return (
    (value.type === "text" && typeof value.text === "string") ||
    (value.type === "image" && has("image", "imageUrl", "data", "fileId")) ||
    (value.type === "file" && has("file", "fileUrl", "fileData", "fileId"))
  );
}

// Function tools -----------------------------------------------------------------------------------------------------

const originals = new WeakMap<object, AnyFunctionTool>();

/** A copy of the tool that asks Enforra first. */
function guardedTool(
  tool: AnyFunctionTool,
  member: AnyAgent,
  guard: Guard,
  hears: boolean
): AnyFunctionTool {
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
          conversation: hears ? conversationOf(runContext, member) : UNHEARD,
          signal: details?.signal,
          failure: failureOf(original.name)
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
function guardServer(server: MCPServer, guard: Guard, hears: boolean): void {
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
    const running = calls.getStore();
    try {
      return await guard.run(toolName, args ?? {}, (effective) => call(args && effective), {
        context: { mcp_server_key: name, mcp_server_name: name, mcp_tool: toolName.slice(0, 256) },
        signal,
        failure: (result) =>
          typeof result === "object" && result !== null && "isError" in result && result.isError
            ? "ToolError"
            : undefined,
        conversation: hears && running?.isOpen ? running.conversation : UNHEARD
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
