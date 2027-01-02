import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput, LocalAuditLogger } from "@enforra/local-audit";
import type { PolicyFile } from "@enforra/policy-core";
import { createClient } from "@enforra/sdk-node";
import { guardMcpServer, type WrappedMcpToolResult } from "../src/index.js";

type StoredCallback = (...args: unknown[]) => unknown;

interface RegisteredToolHandle {
  description?: string;
  update(updates: { name?: string; description?: string; callback?: StoredCallback }): void;
}

interface StoredTool {
  name: string;
  description?: string;
  config?: unknown;
  callback: StoredCallback;
}

/**
 * Small server double matching both v1 (`registerTool` + `tool`) and v2 (`registerTool`)
 * shapes of the official MCP SDK without depending on it.
 */
class FakeMcpServer {
  _registeredTools: Record<string, StoredTool> = {};

  registerTool<TArgs extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    config: { description?: string; inputSchema?: { _type?: TArgs } },
    callback: (args: TArgs, extra?: unknown) => unknown
  ): RegisteredToolHandle {
    let currentName = name;
    const entry: StoredTool = {
      name,
      description: config.description,
      config,
      callback: callback as StoredCallback
    };
    this._registeredTools[currentName] = entry;

    return {
      description: config.description,
      update: (updates) => {
        if (updates.description !== undefined) {
          entry.description = updates.description;
        }
        if (updates.callback !== undefined) {
          entry.callback = updates.callback;
        }
        if (updates.name !== undefined && updates.name !== currentName) {
          delete this._registeredTools[currentName];
          currentName = updates.name;
          entry.name = currentName;
          this._registeredTools[currentName] = entry;
        }
      }
    };
  }

  tool<TArgs extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    callback: (args: TArgs, extra?: unknown) => unknown
  ): RegisteredToolHandle;
  tool<TArgs extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    description: string,
    callback: (args: TArgs, extra?: unknown) => unknown
  ): RegisteredToolHandle;
  tool<TArgs extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    description: string,
    paramsSchema: Record<string, unknown>,
    callback: (args: TArgs, extra?: unknown) => unknown
  ): RegisteredToolHandle;
  tool<TArgs extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    description: string,
    paramsSchema: Record<string, unknown>,
    annotations: Record<string, unknown>,
    callback: (args: TArgs, extra?: unknown) => unknown
  ): RegisteredToolHandle;
  tool(name: string, ...rest: unknown[]): RegisteredToolHandle {
    const callback = rest[rest.length - 1] as StoredCallback;
    const description = typeof rest[0] === "string" ? rest[0] : undefined;
    return this.registerTool(name, { description }, callback);
  }

  async invoke(name: string, ...callArgs: unknown[]): Promise<WrappedMcpToolResult> {
    const entry = this._registeredTools[name];
    if (!entry) {
      throw new Error(`Tool "${name}" is not registered`);
    }
    return (await entry.callback(...callArgs)) as WrappedMcpToolResult;
  }
}

/**
 * Minimal v1-style server whose `tool()` stores directly into `_registeredTools`
 * instead of delegating to `registerTool()`.
 */
class DirectV1McpServer {
  _registeredTools: Record<string, StoredTool> = {};

  tool(name: string, ...rest: unknown[]): RegisteredToolHandle {
    const callback = rest[rest.length - 1] as StoredCallback;
    const entry: StoredTool = { name, callback };
    this._registeredTools[name] = entry;
    return {
      update: (updates) => {
        if (updates.callback !== undefined) {
          entry.callback = updates.callback;
        }
      }
    };
  }

  async invoke(name: string, ...callArgs: unknown[]): Promise<WrappedMcpToolResult> {
    const entry = this._registeredTools[name];
    if (!entry) {
      throw new Error(`Tool "${name}" is not registered`);
    }
    return (await entry.callback(...callArgs)) as WrappedMcpToolResult;
  }
}

/**
 * Minimal v2-style server that only exposes `registerTool` (no legacy `tool` method).
 */
class V2OnlyMcpServer {
  _registeredTools: Record<string, StoredTool> = {};

  registerTool(name: string, config: { description?: string }, callback: StoredCallback): void {
    this._registeredTools[name] = { name, config, callback };
  }

  async invoke(name: string, ...callArgs: unknown[]): Promise<WrappedMcpToolResult> {
    const entry = this._registeredTools[name];
    if (!entry) {
      throw new Error(`Tool "${name}" is not registered`);
    }
    return (await entry.callback(...callArgs)) as WrappedMcpToolResult;
  }
}

interface V1RegisteredTool {
  description?: string;
  callback: StoredCallback;
  update(updates: {
    name?: string;
    description?: string;
    paramsSchema?: unknown;
    callback?: StoredCallback;
  }): void;
}

/**
 * Fake matching MCP SDK v1.32.3 internals:
 * - `_registeredTools[name]` holds the returned tool handle itself.
 * - `update()` closes over the original `name` and never reassigns it after a rename.
 * - `update()` mutates `_registeredTools` before validating `paramsSchema`, which can throw.
 * - `experimental.tasks.registerToolTask()` bypasses `registerTool()` and `tool()`.
 */
class V1QuirkMcpServer {
  _registeredTools: Record<string, V1RegisteredTool> = {};

  experimental = {
    tasks: {
      registerToolTask: (
        name: string,
        _config: Record<string, unknown>,
        handler: StoredCallback
      ) => {
        const entry: V1RegisteredTool = {
          callback: handler,
          update: () => {}
        };
        this._registeredTools[name] = entry;
        return entry;
      }
    }
  };

  registerTool(
    name: string,
    config: { description?: string },
    callback: StoredCallback
  ): V1RegisteredTool {
    const registered: V1RegisteredTool = {
      description: config.description,
      callback,
      update: (updates) => {
        if (typeof updates.name !== "undefined" && updates.name !== name) {
          delete this._registeredTools[name];
          this._registeredTools[updates.name] = registered;
        }
        if (updates.paramsSchema === "INVALID_SCHEMA") {
          throw new Error("Invalid paramsSchema");
        }
        if (updates.description !== undefined) {
          registered.description = updates.description;
        }
        if (updates.callback !== undefined) {
          registered.callback = updates.callback;
        }
      }
    };
    this._registeredTools[name] = registered;
    return registered;
  }

  async invoke(name: string, ...callArgs: unknown[]): Promise<WrappedMcpToolResult> {
    const entry = this._registeredTools[name];
    if (!entry) {
      throw new Error(`Tool "${name}" is not registered`);
    }
    return (await entry.callback(...callArgs)) as WrappedMcpToolResult;
  }
}

function createMemoryAuditLogger(events: AuditEventInput[]): LocalAuditLogger {
  return {
    async append(event: AuditEventInput) {
      events.push(event);
      return {
        id: `audit-${events.length}`,
        timestamp: "2026-05-22T00:00:00.000Z",
        agent: event.agent,
        tool: event.tool,
        decision: event.decision,
        matchedPolicyId: event.matchedPolicyId,
        status: event.status,
        argsRedacted: event.args,
        contextRedacted: event.context,
        durationMs: event.durationMs,
        error: event.error
      };
    }
  };
}

const shopPolicy: PolicyFile = {
  version: 1,
  defaults: { decision: "block" },
  policies: [
    {
      id: "allow-small-refund",
      match: { agent: "support-agent", tool: "refund_customer" },
      conditions: [{ field: "args.amount", operator: "lte", value: 50 }],
      decision: "allow"
    },
    {
      id: "approve-large-refund",
      match: { agent: "support-agent", tool: "refund_customer" },
      conditions: [{ field: "args.amount", operator: "gt", value: 50 }],
      decision: "require_approval"
    },
    {
      id: "log-status-check",
      match: { agent: "support-agent", tool: "server_status" },
      decision: "log_only"
    },
    {
      id: "allow-manager-override",
      match: { agent: "manager-agent", tool: "refund_customer" },
      conditions: [{ field: "context.scopes", operator: "includes", value: "refunds" }],
      decision: "allow"
    },
    {
      id: "allow-dev-shell",
      match: { agent: "support-agent", tool: "run_diagnostics" },
      conditions: [{ field: "context.environment", operator: "eq", value: "development" }],
      decision: "allow"
    }
  ]
};

interface CallContext {
  signal?: AbortSignal;
  mcpReq?: { signal: AbortSignal };
  http?: { authInfo: { scopes: string[] } };
}

describe("guardMcpServer", () => {
  it("allows calls permitted by policy and executes the registered handler", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const handler = vi.fn(async ({ amount }: { amount: number }) => ({
      content: [{ type: "text" as const, text: `$${amount.toFixed(2)} refunded` }]
    }));

    // Preserves the server's original TypeScript type for typed inputSchema arguments.
    server.registerTool(
      "refund_customer",
      { inputSchema: {} as { _type?: { amount: number } } },
      handler
    );

    const result = await server.invoke("refund_customer", { amount: 25 });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ amount: 25 });
    expect(result).toMatchObject({
      ok: true,
      decision: "allow",
      executed: true,
      isError: false,
      content: [{ type: "text", text: "$25.00 refunded" }]
    });
    expect(events.map((e) => e.status)).toEqual(["decision_logged", "executed"]);
  });

  it("blocks calls denied by policy without running the handler", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer(), {
      context: { environment: "production" }
    });

    const handler = vi.fn(async () => "diagnostics output");
    server.registerTool("run_diagnostics", {}, handler);

    const result = await server.invoke("run_diagnostics", {});

    expect(handler).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      decision: "block",
      executed: false,
      isError: true
    });
    expect(result.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining("Blocked by policy")
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe("blocked");
  });

  it("enforces require_approval and log_only decisions", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const refundHandler = vi.fn(async () => "refunded");
    const statusHandler = vi.fn(async () => "healthy");

    server.registerTool("refund_customer", {}, refundHandler);
    server.registerTool("server_status", {}, statusHandler);

    const approvalResult = await server.invoke("refund_customer", { amount: 500 });
    expect(refundHandler).not.toHaveBeenCalled();
    expect(approvalResult).toMatchObject({
      ok: false,
      decision: "require_approval",
      executed: false,
      isError: true
    });

    const statusResult = await server.invoke("server_status", {});
    expect(statusHandler).toHaveBeenCalledTimes(1);
    expect(statusResult).toMatchObject({
      ok: true,
      decision: "log_only",
      executed: true,
      isError: false,
      content: [{ type: "text", text: "healthy" }]
    });
  });

  it("applies default policy decision to a tool that no rule names", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const handler = vi.fn(async () => "deleted everything");
    server.registerTool("delete_all_users", {}, handler);

    const result = await server.invoke("delete_all_users", { confirm: true });

    expect(handler).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      decision: "block",
      executed: false,
      isError: true
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tool: "delete_all_users",
      decision: "block",
      status: "blocked"
    });
  });

  it("guards tools registered with the v1 tool() method across all arities without double-wrapping", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const statusHandler = vi.fn(async () => "ok");
    const refundHandler = vi.fn(async ({ amount }: { amount: number }) => `refund:${amount}`);
    const unknownHandler = vi.fn(async () => "secret");
    const annotatedHandler = vi.fn(async () => "annotated");

    // 2 arguments: (name, cb)
    server.tool("server_status", statusHandler);
    // 3 arguments: (name, description, cb)
    server.tool("refund_customer", "Refund customer", refundHandler);
    // 4 arguments: (name, description, schema, cb)
    server.tool("unnamed_tool", "No rule matches", { id: "string" }, unknownHandler);
    // 5 arguments: (name, description, schema, annotations, cb)
    server.tool("run_diagnostics", "Run diagnostics", {}, { readOnlyHint: true }, annotatedHandler);

    const statusRes = await server.invoke("server_status");
    expect(statusHandler).toHaveBeenCalledTimes(1);
    expect(statusRes.ok).toBe(true);
    // Exactly 2 audit events (decision_logged + logged), proving no double-wrapping.
    expect(events).toHaveLength(2);

    const refundAllowed = await server.invoke("refund_customer", { amount: 10 });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(refundAllowed.content).toEqual([{ type: "text", text: "refund:10" }]);

    const refundBlocked = await server.invoke("refund_customer", { amount: 100 });
    expect(refundHandler).toHaveBeenCalledTimes(1);
    expect(refundBlocked.decision).toBe("require_approval");

    const unnamedRes = await server.invoke("unnamed_tool", { id: "1" });
    expect(unknownHandler).not.toHaveBeenCalled();
    expect(unnamedRes.decision).toBe("block");

    const diagRes = await server.invoke("run_diagnostics", {});
    expect(annotatedHandler).not.toHaveBeenCalled();
    expect(diagRes.decision).toBe("block");
  });

  it("guards v1 servers whose tool() does not delegate to registerTool()", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new DirectV1McpServer());

    const allowedHandler = vi.fn(async () => "done");
    const blockedHandler = vi.fn(async () => "should not run");

    const handle = server.tool("refund_customer", "Refund", allowedHandler);
    server.tool("unknown_tool", blockedHandler);

    expect((await server.invoke("refund_customer", { amount: 20 })).ok).toBe(true);
    expect(allowedHandler).toHaveBeenCalledTimes(1);

    expect((await server.invoke("unknown_tool", {})).decision).toBe("block");
    expect(blockedHandler).not.toHaveBeenCalled();

    const replacement = vi.fn(async () => "updated");
    handle.update({ callback: replacement });
    expect((await server.invoke("refund_customer", { amount: 200 })).decision).toBe(
      "require_approval"
    );
    expect(replacement).not.toHaveBeenCalled();
  });

  it("works with v2 servers that only have registerTool() and do not define tool()", async () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const server = guardMcpServer(client, new V2OnlyMcpServer());

    expect("tool" in server).toBe(false);

    const handler = vi.fn(async () => "ok");
    server.registerTool("refund_customer", { description: "Refund" }, handler);

    expect((await server.invoke("refund_customer", { amount: 15 })).ok).toBe(true);
    expect((await server.invoke("refund_customer", { amount: 99 })).decision).toBe(
      "require_approval"
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("guards callbacks replaced via tool.update({ callback }) and keeps non-callback updates working", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const firstHandler = vi.fn(async () => "first");
    const secondHandler = vi.fn(async ({ amount }: { amount: number }) => `second:${amount}`);

    const handle = server.registerTool("refund_customer", { description: "v1" }, firstHandler);

    // Non-callback update passes through without touching the callback.
    handle.update({ description: "v2" });
    expect(server._registeredTools["refund_customer"]?.description).toBe("v2");
    expect((await server.invoke("refund_customer", { amount: 10 })).content).toEqual([
      { type: "text", text: "first" }
    ]);

    // Replacing callback wraps the new handler as well.
    handle.update({ callback: secondHandler as StoredCallback });

    const blockedResult = await server.invoke("refund_customer", { amount: 500 });
    expect(secondHandler).not.toHaveBeenCalled();
    expect(blockedResult).toMatchObject({
      ok: false,
      decision: "require_approval",
      executed: false
    });

    const allowedResult = await server.invoke("refund_customer", { amount: 20 });
    expect(secondHandler).toHaveBeenCalledTimes(1);
    expect(allowedResult).toMatchObject({
      ok: true,
      decision: "allow",
      executed: true,
      content: [{ type: "text", text: "second:20" }]
    });

    // Renaming a tool updates the rule tool name used in subsequent policy checks.
    handle.update({ name: "unlisted_tool" });
    const renamedResult = await server.invoke("unlisted_tool", { amount: 5 });
    expect(secondHandler).toHaveBeenCalledTimes(1);
    expect(renamedResult.decision).toBe("block");
  });

  it("rejects non-function callback passed to tool.update({ callback })", () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());
    const handle = server.registerTool("refund_customer", {}, () => "ok");

    expect(() =>
      handle.update({ callback: "not-a-function" as unknown as StoredCallback })
    ).toThrow(/callback/i);
  });

  it("passes agent and static or dynamic context options to policy evaluation", async () => {
    const { signal } = new AbortController();

    // 1. Static context + explicit agent option overriding client default
    const staticEvents: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(staticEvents), "other-agent");
    const devServer = guardMcpServer(client, new FakeMcpServer(), {
      agent: "support-agent",
      context: { environment: "development" }
    });
    const diagHandler = vi.fn(async () => "diag-ok");
    devServer.registerTool("run_diagnostics", {}, diagHandler);

    const devRes = await devServer.invoke("run_diagnostics", {});
    expect(devRes.ok).toBe(true);
    expect(diagHandler).toHaveBeenCalledTimes(1);
    expect(staticEvents[0]).toMatchObject({
      agent: "support-agent",
      context: { environment: "development" }
    });

    // 2. Dynamic context receiving (args, call) from the MCP SDK
    const managerEvents: AuditEventInput[] = [];
    const managerClient = createClient(shopPolicy, createMemoryAuditLogger(managerEvents));
    const managerServer = guardMcpServer(managerClient, new FakeMcpServer(), {
      agent: "manager-agent",
      context: (_args, call: CallContext) => ({
        scopes: call.http?.authInfo.scopes ?? []
      })
    });
    const refundHandler = vi.fn(async ({ amount }: { amount: number }) => `refunded ${amount}`);
    managerServer.registerTool("refund_customer", {}, refundHandler);

    const allowedWithScope = await managerServer.invoke(
      "refund_customer",
      { amount: 5000 },
      { mcpReq: { signal }, http: { authInfo: { scopes: ["refunds"] } } }
    );
    expect(allowedWithScope.ok).toBe(true);
    expect(refundHandler).toHaveBeenCalledTimes(1);

    const blockedWithoutScope = await managerServer.invoke(
      "refund_customer",
      { amount: 5000 },
      { mcpReq: { signal }, http: { authInfo: { scopes: ["read"] } } }
    );
    expect(blockedWithoutScope.decision).toBe("block");
    expect(refundHandler).toHaveBeenCalledTimes(1);
  });

  it("handles tools without arguments in both SDK v1 and v2 while keeping call context out of args", async () => {
    const { signal } = new AbortController();
    const contexts: CallContext[] = [{ signal }, { mcpReq: { signal } }];

    for (const call of contexts) {
      const events: AuditEventInput[] = [];
      const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
      const server = guardMcpServer(client, new FakeMcpServer());

      // In both SDK v1 and v2, tools without inputSchema receive `(extra)` as their first parameter.
      const noArgHandler = vi.fn((extra?: unknown) => {
        const ctx = extra as CallContext | undefined;
        return ctx?.signal || ctx?.mcpReq?.signal ? "has-signal" : "no-signal";
      });
      server.registerTool("server_status", {}, noArgHandler as StoredCallback);

      const res = await server.invoke("server_status", call);
      expect(res.ok).toBe(true);
      expect(res.content).toEqual([{ type: "text", text: "has-signal" }]);
      expect(noArgHandler).toHaveBeenCalledWith(call);
      expect(events.map((e) => e.args)).toEqual([{}, {}]);
    }
  });

  it("throws when _registeredTools is already non-empty", () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");

    // Plain object `_registeredTools` (as in official MCP SDK v1 and v2)
    const serverWithExisting = new FakeMcpServer();
    serverWithExisting.registerTool("refund_customer", {}, () => "unchecked");

    expect(() => guardMcpServer(client, serverWithExisting)).toThrow(
      /guardMcpServer.*new McpServer/
    );

    // Map `_registeredTools`
    const mapServer = {
      _registeredTools: new Map([["existing", {}]]),
      registerTool: () => {}
    };
    expect(() => guardMcpServer(client, mapServer)).toThrow(/guardMcpServer.*new McpServer/);
  });

  it("throws and refuses to register when the last argument is not a function", () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    const registerRaw = server.registerTool as unknown as (...args: unknown[]) => unknown;
    const toolRaw = server.tool as unknown as (...args: unknown[]) => unknown;

    expect(() => registerRaw("refund_customer", {})).toThrow(/handler function/i);
    expect(() => registerRaw("refund_customer", {}, "not-a-function")).toThrow(/handler function/i);
    expect(() => registerRaw("refund_customer")).toThrow(/handler function/i);
    expect(() => toolRaw("refund_customer", "description", null)).toThrow(/handler function/i);
    expect(() => registerRaw("", {}, () => "ok")).toThrow(/tool name/i);

    // Fail closed: none of those invalid calls registered an unchecked tool.
    expect(Object.keys(server._registeredTools)).toEqual([]);
  });

  it("throws when given an object without registerTool() or tool()", () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const invalid = {} as unknown as FakeMcpServer;

    expect(() => guardMcpServer(client, invalid)).toThrow(/registerTool\(\) or tool\(\)/);
  });

  it("only wraps the guarded server instance and leaves other instances untouched", async () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const guarded = guardMcpServer(client, new FakeMcpServer());
    const unguarded = new FakeMcpServer();

    const guardedHandler = vi.fn(() => "blocked");
    const unguardedHandler = vi.fn(() => "ran");

    guarded.registerTool("unlisted_tool", {}, guardedHandler);
    unguarded.registerTool("unlisted_tool", {}, unguardedHandler);

    const guardedResult = await guarded.invoke("unlisted_tool", {});
    expect(guardedHandler).not.toHaveBeenCalled();
    expect(guardedResult.decision).toBe("block");

    const unguardedResult = await unguarded.invoke("unlisted_tool", {});
    expect(unguardedHandler).toHaveBeenCalledTimes(1);
    expect(unguardedResult).toBe("ran");
  });

  it("handles concurrent tool invocations without mixing arguments", async () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const server = guardMcpServer(client, new FakeMcpServer());

    server.registerTool("refund_customer", {}, async ({ amount }: { amount: number }) => {
      await new Promise((resolve) => setTimeout(resolve, amount === 10 ? 20 : 5));
      return `refund:${amount}`;
    });

    const [small, large, medium] = await Promise.all([
      server.invoke("refund_customer", { amount: 10 }),
      server.invoke("refund_customer", { amount: 500 }),
      server.invoke("refund_customer", { amount: 30 })
    ]);

    expect(small).toMatchObject({ ok: true, content: [{ type: "text", text: "refund:10" }] });
    expect(large).toMatchObject({ ok: false, decision: "require_approval", executed: false });
    expect(medium).toMatchObject({ ok: true, content: [{ type: "text", text: "refund:30" }] });
  });

  it("fails closed when experimental.tasks.registerToolTask() is called on a guarded server", () => {
    const client = createClient(shopPolicy, createMemoryAuditLogger([]), "support-agent");
    const guarded = guardMcpServer(client, new V1QuirkMcpServer());
    const unguarded = new V1QuirkMcpServer();

    const taskHandler = vi.fn(() => "task-ran");
    expect(() =>
      guarded.experimental.tasks.registerToolTask("delete_all_users", {}, taskHandler)
    ).toThrow(/registerToolTask/);
    expect(Object.keys(guarded._registeredTools)).toEqual([]);

    // Unguarded instance remains unaffected.
    unguarded.experimental.tasks.registerToolTask("delete_all_users", {}, taskHandler);
    expect(Object.keys(unguarded._registeredTools)).toEqual(["delete_all_users"]);
  });

  it("keeps _registeredTools and policy tool name aligned across SDK v1 repeated renames", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new V1QuirkMcpServer());

    const handler = vi.fn(async ({ amount }: { amount: number }) => `refund:${amount}`);
    const handle = server.registerTool("refund_customer", {}, handler as StoredCallback);

    // a -> b -> a: SDK v1 leaves the tool under "b" on the second rename; guard keeps only "a".
    handle.update({ name: "unlisted_tool" });
    expect(Object.keys(server._registeredTools)).toEqual(["unlisted_tool"]);
    expect((await server.invoke("unlisted_tool", { amount: 10 })).decision).toBe("block");
    expect(handler).not.toHaveBeenCalled();

    handle.update({ name: "refund_customer" });
    expect(Object.keys(server._registeredTools)).toEqual(["refund_customer"]);
    expect((await server.invoke("refund_customer", { amount: 10 })).ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);

    // a -> b -> c: SDK v1 leaves "b" next to "c"; guard removes stale key "b" so only "c" remains.
    handle.update({ name: "alias_one" });
    handle.update({ name: "alias_two" });
    expect(Object.keys(server._registeredTools)).toEqual(["alias_two"]);
    const cRes = await server.invoke("alias_two", { amount: 10 });
    expect(cRes.decision).toBe("block");
    expect(events[events.length - 1]?.tool).toBe("alias_two");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("updates policy tool name if SDK v1 update() throws after renaming in _registeredTools", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(shopPolicy, createMemoryAuditLogger(events), "support-agent");
    const server = guardMcpServer(client, new V1QuirkMcpServer());

    const handler = vi.fn(async () => "should-not-run");
    const handle = server.registerTool("refund_customer", {}, handler);

    expect(() => handle.update({ name: "unlisted_tool", paramsSchema: "INVALID_SCHEMA" })).toThrow(
      /Invalid paramsSchema/
    );

    // The tool is now callable as "unlisted_tool", so policy must evaluate it under "unlisted_tool".
    expect(Object.keys(server._registeredTools)).toEqual(["unlisted_tool"]);
    const res = await server.invoke("unlisted_tool", { amount: 10 });
    expect(res.decision).toBe("block");
    expect(handler).not.toHaveBeenCalled();
    expect(events[events.length - 1]?.tool).toBe("unlisted_tool");
  });
});
