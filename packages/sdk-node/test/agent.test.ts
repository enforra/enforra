import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AuditEventInput, LocalAuditLogger } from "@enforra/local-audit";
import type { PolicyFile } from "@enforra/policy-core";
import { createClient, createEnforraClient } from "../src/index.js";

const blocksSupport: PolicyFile = {
  version: 1,
  defaults: { decision: "allow" },
  policies: [{ id: "stop-support", match: { agent: "support" }, decision: "block" }]
};

function remember(events: AuditEventInput[]): LocalAuditLogger {
  return {
    async append(event) {
      events.push(event);
      const { args: argsRedacted, context: contextRedacted, ...rest } = event;
      return { id: "1", timestamp: "", argsRedacted, contextRedacted, ...rest };
    }
  };
}

describe("the agent of a call", () => {
  it("is the one of the client when the call names none", async () => {
    const events: AuditEventInput[] = [];
    const execute = vi.fn(async () => "ran");
    const client = createClient(blocksSupport, remember(events), "support");

    const result = await client.enforceToolCall({ tool: "refund", args: {}, execute });

    expect(result.decision).toBe("block");
    expect(execute).not.toHaveBeenCalled();
    expect(events.map(({ agent }) => agent)).toEqual(["support"]);
  });

  it("is the one of the call when both name one", async () => {
    const client = createClient(blocksSupport, remember([]), "support");
    const result = await client.enforceToolCall({
      agent: "sales",
      tool: "refund",
      args: {},
      execute: async () => "ran"
    });

    expect(result).toMatchObject({ decision: "allow", executed: true });
  });

  it("also comes from createEnforraClient", async () => {
    const folder = await mkdtemp(join(tmpdir(), "enforra-agent-"));
    const [policyPath, auditPath] = [join(folder, "policy.yaml"), join(folder, "audit.jsonl")];
    await writeFile(policyPath, JSON.stringify(blocksSupport), "utf8");
    const client = await createEnforraClient({ policyPath, auditPath, agent: "support" });

    const result = await client.enforceToolCall({
      tool: "refund",
      args: {},
      execute: async () => "ran"
    });

    expect(result.decision).toBe("block");
    expect(JSON.parse(await readFile(auditPath, "utf8"))).toMatchObject({ agent: "support" });
  });

  it.each([undefined, ""])("must be there when a rule is for one agent (%j)", async (agent) => {
    const execute = vi.fn(async () => "ran");
    const client = createClient(blocksSupport, remember([]), agent);

    await expect(client.enforceToolCall({ tool: "refund", args: {}, execute })).rejects.toThrow(
      /policy stop-support is for one agent, and this call names none/
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not keep an object of a class from being read as a whole", async () => {
    class DeleteFile {
      readonly args = { path: "a.txt" };
      ran = false;
      get tool(): string {
        return "fs.delete";
      }
      async execute(): Promise<string> {
        this.ran = true;
        return "ran";
      }
    }
    const events: AuditEventInput[] = [];
    const policy = (decision: "allow" | "block"): PolicyFile => ({
      version: 1,
      defaults: { decision: decision === "allow" ? "block" : "allow" },
      policies: [{ id: "delete", match: { tool: "fs.delete" }, decision }]
    });

    const stopped = new DeleteFile();
    await createClient(policy("block"), remember(events)).enforceToolCall(stopped);
    expect(stopped.ran).toBe(false);
    expect(events.at(-1)).toMatchObject({ tool: "fs.delete", decision: "block" });

    const started = new DeleteFile();
    const result = await createClient(policy("allow"), remember(events)).enforceToolCall(started);
    expect(result).toMatchObject({ ok: true, executed: true, data: "ran" });
    expect(started.ran).toBe(true);
  });

  it("can be missing when no rule is for one agent", async () => {
    const events: AuditEventInput[] = [];
    const client = createClient(
      { version: 1, policies: [{ id: "all", match: { agent: "*" }, decision: "log_only" }] },
      remember(events)
    );

    const result = await client.enforceToolCall({
      tool: "refund",
      args: {},
      execute: async () => "ran"
    });

    expect(result).toMatchObject({ decision: "log_only", matchedPolicyId: "all" });
    expect(events[0]?.agent).toBe("unknown-agent");
  });
});
