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
import {
  Agent,
  invokeFunctionTool,
  type FunctionTool,
  type Handoff,
  type MCPServer,
  type Tool
} from "@openai/agents";
import { Blocked, Guard, refuseUnchecked, type Args, type GuardOptions } from "./guard.js";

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
    member.tools = member.tools.map((tool) =>
      isCheckable(tool) ? guardedTool(tool, member.name, guard) : tool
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

// Function tools -----------------------------------------------------------------------------------------------------

const originals = new WeakMap<object, AnyFunctionTool>();

/** A copy of the tool that asks Enforra first. */
function guardedTool(tool: AnyFunctionTool, member: string, guard: Guard): AnyFunctionTool {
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
          context: { sub_agent: member },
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

  const guarded = Object.create(Object.getPrototypeOf(original), {
    ...Object.getOwnPropertyDescriptors(original),
    invoke: { value: invoke, enumerable: true, writable: true, configurable: true },
    // The time a person takes to answer is not the tool's. invokeFunctionTool() above keeps the limit of the original.
    timeoutMs: { value: undefined, enumerable: true, writable: true, configurable: true }
  }) as AnyFunctionTool;
  originals.set(guarded, original);
  return guarded;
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
  const name = server.name
    .replace(/\/\/[^/@\s]*@/u, "//")
    .split("?")[0]
    ?.slice(0, 256); // an address may hold a password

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
            : undefined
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
      (effective) => original.callTool(toolName, effective, ...more),
      more[1]?.signal,
      (text) => [{ type: "text", text }]
    );
  const { callToolResult } = original;
  if (callToolResult) {
    server.callToolResult = (toolName, args, ...more) =>
      ask(
        toolName,
        args,
        (effective) => callToolResult(toolName, effective, ...more),
        more[1]?.signal,
        (text) => ({ content: [{ type: "text", text }], isError: true })
      );
  }
  server.listTools = async () => {
    const tools = await original.listTools();
    guard.register(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as Args | undefined,
        system: name
      }))
    );
    return tools;
  };
}
