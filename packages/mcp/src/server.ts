import type { EnforraClient } from "@enforra/sdk-node";
import { wrapMcpTool } from "./index.js";

type JsonObject = Record<string, unknown>;
type ToolCallback = (...args: unknown[]) => unknown;
type ToolMethod = (...args: unknown[]) => unknown;

/**
 * Minimal runtime shape of an MCP server with `registerTool` (SDK v1 and v2) and/or `tool` (SDK v1).
 */
export type GuardableMcpServer =
  | { registerTool: (...args: never) => unknown; tool?: (...args: never) => unknown }
  | { registerTool?: (...args: never) => unknown; tool: (...args: never) => unknown };

/**
 * Options shared across all tools registered on a guarded MCP server.
 */
export interface GuardMcpServerOptions<TContext = unknown> {
  /**
   * The name/ID of the agent invoking tools on this server.
   * If not specified, uses the enforra client's default agent or defaults to 'mcp-agent'.
   */
  agent?: string;

  /**
   * Static context object, or a function resolving context from the tool arguments and from what the MCP SDK knows
   * about the call, such as who is signed in.
   */
  context?: JsonObject | ((args: JsonObject, call: TContext) => JsonObject);
}

interface ToolState {
  name: string;
}

/**
 * Guards every tool registered on an MCP server by wrapping its handler with `wrapMcpTool`.
 * Call this right after `new McpServer(...)`, before registering any tools.
 *
 * Works with both version 1 (`registerTool` and `tool`) and version 2 (`registerTool`) of the
 * official MCP SDK without depending on it.
 *
 * @param enforra The EnforraClient instance containing loaded policies.
 * @param server The MCP server instance to guard.
 * @param options Optional agent and context settings applied to every registered tool.
 */
export function guardMcpServer<T extends GuardableMcpServer, TContext = unknown>(
  enforra: EnforraClient,
  server: T,
  options?: GuardMcpServerOptions<TContext>
): T {
  const target: unknown = server;
  if (!isRecord(target)) {
    throw new Error("Expected an MCP server object.");
  }

  if (hasRegisteredTools(target)) {
    throw new Error(
      "Tools are already registered on this MCP server and would run without a policy check. " +
        "Call guardMcpServer right after new McpServer(...), before registering any tools."
    );
  }

  if (typeof target["registerTool"] !== "function" && typeof target["tool"] !== "function") {
    throw new Error("Expected an MCP server with a registerTool() or tool() method.");
  }

  // Prevents double-wrapping when a server's `tool()` internally delegates to `this.registerTool()`.
  let wrapping = 0;

  const wrapHandler = (state: ToolState, handler: ToolCallback): ToolCallback => {
    return (...callArgs: unknown[]) => {
      const guarded = wrapMcpTool<JsonObject, unknown, TContext>(enforra, {
        toolName: state.name,
        agent: options?.agent,
        context: options?.context,
        handler: () => handler(...callArgs)
      });

      if (callArgs.length === 0) {
        return guarded({});
      }

      const [first, second] = callArgs;
      if (callArgs.length === 1) {
        return guarded((first ?? {}) as JsonObject | TContext);
      }
      return guarded((first ?? {}) as JsonObject, second as TContext);
    };
  };

  const wrapRegisteredTool = (registered: unknown, state: ToolState): unknown => {
    if (!isRecord(registered) || typeof registered["update"] !== "function") {
      return registered;
    }

    const originalUpdate = registered["update"] as ToolMethod;
    registered["update"] = function (this: unknown, ...updateArgs: unknown[]) {
      const updates = updateArgs[0];
      if (!isRecord(updates)) {
        return originalUpdate.apply(this, updateArgs);
      }

      const hasRename = typeof updates["name"] === "string" && updates["name"].length > 0;
      const nextName = hasRename ? (updates["name"] as string) : state.name;

      let nextUpdates: JsonObject = updates;
      if ("callback" in updates && updates["callback"] !== undefined) {
        if (typeof updates["callback"] !== "function") {
          throw new Error(
            `Cannot guard MCP tool "${nextName}": expected update({ callback }) to be a function.`
          );
        }
        nextUpdates = {
          ...updates,
          callback: wrapHandler(state, updates["callback"] as ToolCallback)
        };
      }

      try {
        const result = originalUpdate.call(this, nextUpdates, ...updateArgs.slice(1));
        if (hasRename) {
          syncRegisteredToolName(target["_registeredTools"], registered, nextName);
        }
        state.name = nextName;
        return result;
      } catch (error) {
        if (hasRename && isRegisteredUnder(target["_registeredTools"], registered, nextName)) {
          syncRegisteredToolName(target["_registeredTools"], registered, nextName);
          state.name = nextName;
        }
        throw error;
      }
    };

    return registered;
  };

  const wrapRegisterMethod = (methodName: "registerTool" | "tool"): void => {
    const original = target[methodName];
    if (typeof original !== "function") {
      return;
    }

    const originalMethod = original as ToolMethod;
    target[methodName] = function (this: unknown, ...args: unknown[]) {
      if (wrapping > 0) {
        return originalMethod.apply(this, args);
      }

      const toolName = args[0];
      if (typeof toolName !== "string" || toolName.length === 0) {
        throw new Error(
          `Cannot guard MCP tool: expected the first argument to ${methodName}() to be a tool name.`
        );
      }

      const lastArg = args[args.length - 1];
      if (args.length < 2 || typeof lastArg !== "function") {
        throw new Error(
          `Cannot guard MCP tool "${toolName}": expected the last argument to ${methodName}() to be a handler function.`
        );
      }

      const state: ToolState = { name: toolName };
      const wrappedArgs = [...args.slice(0, -1), wrapHandler(state, lastArg as ToolCallback)];

      wrapping += 1;
      try {
        const registered = originalMethod.apply(this, wrappedArgs);
        return wrapRegisteredTool(registered, state);
      } finally {
        wrapping -= 1;
      }
    };
  };

  wrapRegisterMethod("registerTool");
  wrapRegisterMethod("tool");

  const experimental = target["experimental"];
  if (isRecord(experimental)) {
    const tasks = experimental["tasks"];
    if (isRecord(tasks) && typeof tasks["registerToolTask"] === "function") {
      tasks["registerToolTask"] = () => {
        throw new Error(
          "guardMcpServer cannot guard task tools; experimental.tasks.registerToolTask() is not supported."
        );
      };
    }
  }

  return server;
}

function syncRegisteredToolName(registry: unknown, registered: unknown, nextName: string): void {
  if (registry instanceof Map) {
    let found = false;
    for (const [key, value] of registry.entries()) {
      if (value === registered) {
        found = true;
        if (key !== nextName) {
          registry.delete(key);
        }
      }
    }
    if (found) {
      registry.set(nextName, registered);
    }
    return;
  }

  if (isRecord(registry)) {
    let found = false;
    for (const key of Object.keys(registry)) {
      if (registry[key] === registered) {
        found = true;
        if (key !== nextName) {
          delete registry[key];
        }
      }
    }
    if (found) {
      registry[nextName] = registered;
    }
  }
}

function isRegisteredUnder(registry: unknown, registered: unknown, name: string): boolean {
  if (registry instanceof Map) {
    return registry.get(name) === registered;
  }
  if (isRecord(registry)) {
    return registry[name] === registered;
  }
  return false;
}

function hasRegisteredTools(server: JsonObject): boolean {
  const registered = server["_registeredTools"];
  if (registered == null) {
    return false;
  }
  if (registered instanceof Map || registered instanceof Set) {
    return registered.size > 0;
  }
  if (Array.isArray(registered)) {
    return registered.length > 0;
  }
  if (typeof registered === "object") {
    return Object.keys(registered).length > 0;
  }
  return false;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}
