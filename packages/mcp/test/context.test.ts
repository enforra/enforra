import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput, LocalAuditLogger } from "@enforra/local-audit";
import type { PolicyFile } from "@enforra/policy-core";
import { createClient } from "@enforra/sdk-node";
import { guardMcpTool, wrapMcpTool } from "../src/index.js";

const onlyManagers: PolicyFile = {
  version: 1,
  policies: [
    {
      id: "managers",
      match: { tool: "refund" },
      conditions: [{ field: "context.scopes", operator: "includes", value: "refunds" }],
      decision: "allow"
    }
  ]
};
const allowAll: PolicyFile = { version: 1, defaults: { decision: "allow" }, policies: [] };

interface CallContext {
  signal?: AbortSignal;
  mcpReq?: { signal: AbortSignal };
  http?: { authInfo: { scopes: string[] } };
}
const { signal } = new AbortController();
const contexts: [string, CallContext][] = [
  ["version 1", { signal }],
  ["version 2", { mcpReq: { signal } }]
];

function remember(events: AuditEventInput[]): LocalAuditLogger {
  return {
    async append(event) {
      events.push(event);
      const { args: argsRedacted, context: contextRedacted, ...rest } = event;
      return { id: "1", timestamp: "", argsRedacted, contextRedacted, ...rest };
    }
  };
}

describe.each(contexts)("the context of a call from the MCP SDK, %s", (_version, call) => {
  it("reaches the tool", async () => {
    const execute = vi.fn<(args: object, call: CallContext) => string>(() => "done");
    const client = createClient(allowAll, remember([]));

    await guardMcpTool(client, { agent: "a", tool: "t", execute })({ amount: 20 }, call);
    await wrapMcpTool(client, { agent: "a", toolName: "t", handler: execute })(
      { amount: 20 },
      call
    );

    expect(execute.mock.calls).toEqual([
      [{ amount: 20 }, call],
      [{ amount: 20 }, call]
    ]);
  });

  it("does not stand in the arguments of a tool without an inputSchema", async () => {
    const events: AuditEventInput[] = [];
    const execute = vi.fn<(args: object, call: CallContext) => string>(() => "done");
    const list = guardMcpTool(createClient(allowAll, remember(events)), {
      agent: "a",
      tool: "t",
      execute
    });

    await list(call);

    expect(execute).toHaveBeenCalledWith({}, call);
    expect(events.map(({ args }) => args)).toEqual([{}, {}]);
  });
});

describe("rules about who is calling", () => {
  it.each([
    [["refunds"], "allow"],
    [["read"], "block"]
  ])("with the scopes %j, the decision is %s", async (scopes, decision) => {
    const refund = guardMcpTool(createClient(onlyManagers, remember([])), {
      agent: "a",
      tool: "refund",
      context: (_args, call: CallContext) => ({ scopes: call.http?.authInfo.scopes ?? [] }),
      execute: () => "refunded"
    });

    const result = await refund(
      { amount: 20 },
      { mcpReq: { signal }, http: { authInfo: { scopes } } }
    );
    expect(result.decision).toBe(decision);
  });

  it("an argument with the name of a context is still an argument", async () => {
    const execute = vi.fn<(args: object) => string>(() => "done");
    const args = { signal: "red", mcpReq: { signal: {} } };
    await guardMcpTool(createClient(allowAll, remember([])), { agent: "a", tool: "t", execute })(
      args
    );

    expect(execute).toHaveBeenCalledWith(args);
  });
});
