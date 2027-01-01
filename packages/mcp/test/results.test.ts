import { describe, expect, it } from "vitest";
import type { LocalAuditLogger } from "@enforra/local-audit";
import type { PolicyFile } from "@enforra/policy-core";
import { createClient } from "@enforra/sdk-node";
import { guardMcpTool, wrapMcpTool } from "../src/index.js";

/** What a tool may return with the official MCP SDK. The type check fails when our answer does not fit any more. */
type SdkContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string }
  | { type: "resource"; resource: { uri: string; text: string } | { uri: string; blob: string } };

/** The SDK also allows fields that it does not name. TypeScript only accepts a type there, and not an interface. */
type SdkResult = { [field: string]: unknown; content: SdkContent[]; isError?: boolean };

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
    [{ type: "resource", resource: { uri: "file:///x", text: "x" } }],
    [{ type: "resource", resource: { uri: "file:///x", blob: "AAAA" }, annotations: {} }]
  ])("stays as it is: %j", async (item) => {
    const given = [{ type: "text", text: "Here it is" }, item];
    const result = await wrap(9, () => ({ content: given }))({});
    const content: SdkContent[] = result.content;

    expect(result).toMatchObject({ ok: true, isError: false });
    expect(content).toEqual(given);
  });

  it("keeps structuredContent and _meta", async () => {
    const answer = { content: [], structuredContent: { total: 3 }, _meta: { page: 1 } };
    expect(await wrap(9, () => answer)({})).toMatchObject(answer);
  });

  it.each([
    { type: "paragraph", text: "x" },
    { type: "image", url: "https://example.com/a.png" },
    { type: "resource", uri: "file:///x" }
  ])("is a text when it is something else, also with a content of its own: %j", async (item) => {
    const article = { content: [item] };
    expect((await wrap(9, () => article)({})).content).toEqual([
      { type: "text", text: JSON.stringify(article) }
    ]);
  });

  it("turns a BigInt deep inside the answer into digits", async () => {
    const answer = { order: { id: 42n, total: { cents: 9007199254740993n }, status: "created" } };
    const result = await wrap(9, () => answer)({});

    expect(result).toMatchObject({ ok: true, isError: false, data: answer });
    expect(result.content).toEqual([
      {
        type: "text",
        text: '{"order":{"id":"42","total":{"cents":"9007199254740993"},"status":"created"}}'
      }
    ]);
  });

  it("says the tool ran when its answer cannot be written as text", async () => {
    const answer: Record<string, unknown> = { name: "loop" };
    answer["self"] = answer;
    const result = await wrap(9, () => answer)({});

    expect(result).toMatchObject({ ok: true, isError: false, data: answer });
    expect(result.content).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/^The tool ran, .*Do not run it again\.$/s)
      }
    ]);
  });

  it("can always be sent as JSON, and keeps the original for your own code", async () => {
    const loop: Record<string, unknown> = { name: "loop" };
    loop["self"] = loop;

    for (const answer of [{ id: 42n }, loop]) {
      for (const works of [9, 1]) {
        // With 1, the audit log breaks after the tool has run.
        const result = await wrap(works, () => answer)({});
        const sent = JSON.parse(JSON.stringify(result));

        expect(sent.content[0].text).not.toBe("");
        expect(sent).not.toHaveProperty("data");
        expect(result).toHaveProperty("data", answer);
      }
    }

    const ordinary = await wrap(9, () => ({ id: 7 }))({});
    expect(JSON.parse(JSON.stringify(ordinary))).toHaveProperty("data", { id: 7 });
  });

  it("gives a text for an answer that writes itself as nothing, or throws something odd", async () => {
    const nothing = { toJSON: () => undefined };
    const odd = {
      toJSON: () => {
        throw Object.create(null);
      }
    };

    expect((await wrap(9, () => nothing)({})).content).toEqual([{ type: "text", text: "" }]);
    expect((await wrap(9, () => odd)({})).content).toEqual([
      {
        type: "text",
        text: "The tool ran, but its answer could not be turned into text (unknown error). Do not run it again."
      }
    ]);
  });

  it("gives an empty text for a function or a symbol", async () => {
    const fn = () => "value";
    const symbol = Symbol("value");

    for (const answer of [fn, symbol]) {
      const result = await wrap(9, () => answer)({});
      expect(result).toMatchObject({ ok: true, isError: false, data: answer });
      expect(result.content).toEqual([{ type: "text", text: "" }]);
    }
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

  it("can be returned to the official MCP SDK as it is", async () => {
    const enforra = createClient(allowAll, logThatFailsAfter(9));
    const guarded = guardMcpTool(enforra, { agent: "a", tool: "t", execute: () => "done" });
    const results: SdkResult[] = [await guarded({}), await wrap(9, () => "done")({})];

    for (const { content, isError } of results) {
      expect(content).toEqual([{ type: "text", text: "done" }]);
      expect(isError).toBe(false);
    }
  });
});
