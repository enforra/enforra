import type { EnforceToolCallResult, EnforraClient } from "@enforra/sdk-node";

export { guardMcpServer, type GuardMcpServerOptions, type GuardableMcpServer } from "./server.js";

type JsonObject = Record<string, unknown>;
type McpTextContent = {
  type: "text";
  text: string;
};

/** Other fields, such as `annotations`, are passed on as the tool has made them. */
type McpOtherFields = { [field: string]: unknown };
type McpMediaContent = McpOtherFields & {
  type: "image" | "audio";
  data: string;
  mimeType: string;
};
type McpLinkContent = McpOtherFields & {
  type: "resource_link";
  uri: string;
  name: string;
};
type McpResourceContent = McpOtherFields & {
  type: "resource";
  resource: McpOtherFields & ({ uri: string; text: string } | { uri: string; blob: string });
};
export type McpContent = McpTextContent | McpMediaContent | McpLinkContent | McpResourceContent;

type SuccessfulDecision = "allow" | "log_only";
type McpLikeResult = {
  content: McpContent[];
  structuredContent?: JsonObject;
  _meta?: JsonObject;
  isError?: boolean;
};

/** Without these fields, a client of the official MCP SDK refuses the whole answer. */
const requiredFields: ReadonlyMap<unknown, readonly string[]> = new Map([
  ["text", ["text"]],
  ["image", ["data", "mimeType"]],
  ["audio", ["data", "mimeType"]],
  ["resource_link", ["uri", "name"]]
]);

/**
 * Options for guarding an MCP-style tool call.
 */
export interface GuardMcpToolOptions<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
  TContext = unknown
> {
  /**
   * The name/ID of the agent invoking the tool.
   */
  agent: string;

  /**
   * The name of the tool being executed (e.g. 'mcp.filesystem.read').
   */
  tool: string;

  /**
   * Static context object, or a function resolving context from the tool arguments and from what the MCP SDK knows
   * about the call, such as who is signed in.
   */
  context?: JsonObject | ((args: TArgs, call: TContext) => JsonObject);

  /**
   * The actual tool execution handler to guard.
   */
  execute: (args: TArgs, call: TContext) => Promise<TResult> | TResult;
}

/**
 * Structured result returned by the guarded tool handler.
 * It is directly compatible with the MCP CallToolResult structure. These results are types and not interfaces, because
 * TypeScript does not accept an interface where the official MCP SDK allows further fields.
 */
export type GuardMcpToolResult<TResult = unknown> = {
  /**
   * Whether the tool execution was allowed and completed successfully.
   */
  ok: boolean;

  /**
   * The policy decision evaluated by Enforra.
   */
  decision: "allow" | "log_only" | "block" | "require_approval";

  /**
   * Whether the tool execute handler was actually run.
   */
  executed: boolean;

  /**
   * The match description or reason from the policy evaluation.
   */
  reason: string;

  /**
   * The result data returned by the tool handler if execution succeeded.
   */
  data?: TResult;

  /**
   * Error message if execution threw an error or was blocked.
   */
  error?: string;

  /**
   * The handler has run, but its audit event could not be written. Do not simply run it again.
   */
  auditFailed?: true;

  /**
   * Standard MCP tool response content list.
   */
  content: McpContent[];

  /**
   * The structured part of the response, when the handler returned one.
   */
  structuredContent?: JsonObject;

  /**
   * The MCP metadata of the response, when the handler returned some.
   */
  _meta?: JsonObject;

  /**
   * Standard MCP tool response error flag.
   */
  isError: boolean;
};

/**
 * Wraps an MCP-style tool handler with Enforra policy enforcement.
 * Returns a function that accepts tool arguments and returns a structured result.
 *
 * @param enforra The EnforraClient instance containing loaded policies.
 * @param options Options defining the agent, tool, context, and handler logic.
 */
export function guardMcpTool<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
  TContext = unknown
>(
  enforra: EnforraClient,
  options: GuardMcpToolOptions<TArgs, TResult, TContext>
): (args: TArgs | TContext, call?: TContext) => Promise<GuardMcpToolResult<TResult>> {
  return async (...given): Promise<GuardMcpToolResult<TResult>> => {
    const [args, ...call] = (isCallContext(given[0]) ? [{}, given[0]] : given) as [TArgs, TContext];
    const resolvedContext =
      typeof options.context === "function" ? options.context(args, ...call) : options.context;

    const enforceResult = await enforra.enforceToolCall({
      agent: options.agent,
      tool: options.tool,
      args,
      context: resolvedContext,
      execute: async () => {
        return await options.execute(args, ...call);
      }
    });

    // 1. Handle block decision
    if (enforceResult.decision === "block") {
      const errorMsg = `Blocked by policy: ${enforceResult.reason}`;
      return {
        ok: false,
        decision: "block",
        executed: false,
        reason: enforceResult.reason,
        error: errorMsg,
        isError: true,
        content: [{ type: "text", text: errorMsg }]
      };
    }

    // 2. Handle require_approval decision
    if (enforceResult.decision === "require_approval") {
      const errorMsg = `Requires approval: ${enforceResult.reason}`;
      return {
        ok: false,
        decision: "require_approval",
        executed: false,
        reason: enforceResult.reason,
        error: errorMsg,
        isError: true,
        content: [{ type: "text", text: errorMsg }]
      };
    }

    // 3. Handle allow or log_only decision
    return enforceResult.ok
      ? createSuccessfulResult(enforceResult.decision, enforceResult.reason, enforceResult.data)
      : createFailedResult(enforceResult);
  };
}

/**
 * Options for wrapping an MCP-style tool call.
 */
export interface WrapMcpToolOptions<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
  TContext = unknown
> {
  /**
   * The name of the tool being executed (e.g. 'github.create_issue').
   */
  toolName: string;

  /**
   * The name/ID of the agent invoking the tool.
   * If not specified, uses the enforra client's default agent or defaults to 'mcp-agent'.
   */
  agent?: string;

  /**
   * Static context object, or a function resolving context from the tool arguments and from what the MCP SDK knows
   * about the call, such as who is signed in.
   */
  context?: JsonObject | ((args: TArgs, call: TContext) => JsonObject);

  /**
   * The actual tool handler function.
   */
  handler: (args: TArgs, call: TContext) => Promise<TResult> | TResult;
}

/**
 * Standard MCP CallToolResult structure returned by wrapMcpTool.
 */
export type McpCallToolResult = {
  content: McpContent[];
  structuredContent?: JsonObject;
  _meta?: JsonObject;
  isError?: boolean;
};

export type WrappedMcpToolResult<TResult = unknown> = McpCallToolResult &
  Omit<GuardMcpToolResult<TResult>, "content" | "isError" | "structuredContent" | "_meta"> & {
    isError: boolean;
  };

/**
 * Wraps an MCP-style tool handler with Enforra policy enforcement.
 * Enforces policies before executing the handler, and maps execution results
 * directly to a standard MCP CallToolResult structure.
 *
 * @param enforra The EnforraClient instance containing loaded policies.
 * @param options Options defining the tool name, agent, context, and handler logic.
 */
export function wrapMcpTool<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
  TContext = unknown
>(
  enforra: EnforraClient,
  options: WrapMcpToolOptions<TArgs, TResult, TContext>
): (args: TArgs | TContext, call?: TContext) => Promise<WrappedMcpToolResult<TResult>> {
  return guardMcpTool(enforra, {
    agent: options.agent ?? enforra.agent ?? "mcp-agent",
    tool: options.toolName,
    context: options.context,
    execute: options.handler
  });
}

/**
 * The official SDK gives a tool without an inputSchema no arguments, only the context of the call. Such a context has an
 * AbortSignal, in version 1 as well as in version 2. Arguments come from JSON, so nobody can send one.
 */
function isCallContext(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value["signal"] instanceof AbortSignal ||
      (isRecord(value["mcpReq"]) && value["mcpReq"]["signal"] instanceof AbortSignal))
  );
}

type FailedCall<TResult> = Extract<EnforceToolCallResult<TResult>, { ok: false }>;

/** The handler threw an error, or the audit log could not be written. */
function createFailedResult<TResult>(call: FailedCall<TResult>): GuardMcpToolResult<TResult> {
  const problem = call.error?.message || "Unknown tool execution error";
  const failed = {
    ok: false,
    decision: call.decision,
    executed: call.executed,
    reason: call.reason,
    error: problem,
    isError: true
  } as const;

  if (!("data" in call)) {
    return { ...failed, content: [{ type: "text", text: `Error: ${problem}` }] };
  }

  // The side effect has happened. An agent that only hears "Error" would try again, and refund twice.
  const { data } = call;
  const text = `The tool ran, but this could not be written to the audit log (${problem}). Do not run it again.`;
  return withData(
    { ...failed, auditFailed: true, content: [{ type: "text", text }, ...contentOf(data)] },
    data
  );
}

function createSuccessfulResult<TResult>(
  decision: SuccessfulDecision,
  reason: string,
  data: TResult
): GuardMcpToolResult<TResult> {
  if (isMcpLikeResult(data)) {
    return {
      ok: true,
      decision,
      executed: true,
      reason,
      data,
      content: data.content,
      ...(data.structuredContent && { structuredContent: data.structuredContent }),
      ...(data._meta && { _meta: data._meta }),
      isError: data.isError === true
    };
  }

  return withData(
    { ok: true, decision, executed: true, reason, isError: false, content: contentOf(data) },
    data
  );
}

/**
 * The MCP SDK sends every field of the result as JSON. When `data` cannot be written as JSON, the agent would get no answer
 * at all. So it stays there for your own code, and is left out of the JSON.
 */
function withData<TFields extends object, TData>(
  fields: TFields,
  data: TData
): TFields & { data: TData } {
  let canBeSent = true;
  try {
    JSON.stringify(data);
  } catch {
    canBeSent = false;
  }

  return Object.defineProperty({ ...fields, data }, "data", { enumerable: canBeSent });
}

function contentOf(data: unknown): McpContent[] {
  return isMcpLikeResult(data) ? data.content : [{ type: "text", text: stringifyToolData(data) }];
}

function stringifyToolData(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }

  if (
    data === undefined ||
    data === null ||
    typeof data === "function" ||
    typeof data === "symbol"
  ) {
    return "";
  }

  try {
    const text = JSON.stringify(data, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value
    );
    return text ?? "";
  } catch (error) {
    const problem = error instanceof Error ? error.message : "unknown error";
    return `The tool ran, but its answer could not be turned into text (${problem}). Do not run it again.`;
  }
}

function isMcpLikeResult(value: unknown): value is McpLikeResult {
  if (!isRecord(value)) {
    return false;
  }

  const content = value["content"];
  if (!Array.isArray(content)) {
    return false;
  }

  return content.every(isMcpContent);
}

function isMcpContent(value: unknown): value is McpContent {
  if (!isRecord(value)) {
    return false;
  }

  const { type, resource } = value;
  return type === "resource"
    ? hasTexts(resource, ["uri", "text"]) || hasTexts(resource, ["uri", "blob"])
    : requiredFields.has(type) && hasTexts(value, requiredFields.get(type) ?? []);
}

function hasTexts(value: unknown, fields: readonly string[]): boolean {
  return isRecord(value) && fields.every((field) => typeof value[field] === "string");
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
