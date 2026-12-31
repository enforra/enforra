import { describe, expect, it } from "vitest";
import type { LocalAuditLogger } from "@enforra/local-audit";
import type { PolicyFile } from "@enforra/policy-core";
import { createClient } from "@enforra/sdk-node";
import { guardMcpTool, wrapMcpTool } from "../src/index.js";

const allowAll: PolicyFile = { version: 1, defaults: { decision: "allow" }, policies: [] };

/** Writes the first `works` events, and then the disk is full. */
function logThatFailsAfter(works: number): LocalAuditLogger {
  let left = works;
  return {
    async append({ args: argsRedacted, context: contextRedacted, ...rest }) {
      left -= 1;
      if (left < 0) {
        throw new Error("disk full");
      }
      return { id: "1", timestamp: "", argsRedacted, contextRedacted, ...rest };
    }
  };
}

const both = [
  [
    "guardMcpTool",
    (works: number, run: () => unknown) =>
      guardMcpTool(createClient(allowAll, logThatFailsAfter(works)), {
        agent: "a",
        tool: "t",
        execute: run
      })
  ],
  [
    "wrapMcpTool",
    (works: number, run: () => unknown) =>
      wrapMcpTool(createClient(allowAll, logThatFailsAfter(works)), {
        agent: "a",
        toolName: "t",
        handler: run
      })
  ]
] as const;

describe.each(both)("the answer of a tool in %s", (_, wrap) => {
  it.each([
    [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }],
    [{ type: "resource_link", uri: "file:///x", name: "x" }],
    [{ type: "resource", resource: { uri: "file:///x", text: "x" } }]
  ])("stays as it is: %j", async (item) => {
    const content = [{ type: "text", text: "Here it is" }, item];
    const result = await wrap(9, () => ({ content }))({});

    expect(result).toMatchObject({ ok: true, isError: false });
    expect(result.content).toEqual(content);
  });

  it("keeps structuredContent and _meta", async () => {
    const answer = { content: [], structuredContent: { total: 3 }, _meta: { page: 1 } };
    expect(await wrap(9, () => answer)({})).toMatchObject(answer);
  });

  it("is a text when it is something else, also with a content of its own", async () => {
    const article = { content: [{ type: "paragraph", text: "x" }] };
    expect((await wrap(9, () => article)({})).content).toEqual([
      { type: "text", text: JSON.stringify(article) }
    ]);
  });

  it("says that the tool ran when only the audit log failed", async () => {
    const result = await wrap(1, () => "refund ref_1 created")({});

    expect(result).toMatchObject({
      ok: false,
      executed: true,
      auditFailed: true,
      data: "refund ref_1 created",
      error: "disk full"
    });
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/^The tool ran, .*disk full.* Do not run it again\.$/)
      },
      { type: "text", text: "refund ref_1 created" }
    ]);
  });

  it("is an error when the log failed before the tool could run", async () => {
    let ran = false;
    const result = await wrap(0, () => {
      ran = true;
    })({});

    expect(ran).toBe(false);
    expect(result).toMatchObject({ executed: false, isError: true });
    expect(result.content).toEqual([{ type: "text", text: "Error: disk full" }]);
  });
});
