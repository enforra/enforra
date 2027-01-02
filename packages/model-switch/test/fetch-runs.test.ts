import { describe, expect, it } from "vitest";
import { fetchRuns } from "../src/fetch-runs.js";

function fakeN8n(...answers: Array<object | Response>): {
  n8n: Parameters<typeof fetchRuns>[0];
  asked: URL[];
  keys: Array<string | null>;
} {
  const asked: URL[] = [];
  const keys: Array<string | null> = [];
  const load: typeof fetch = (url, options) => {
    asked.push(new URL(String(url)));
    keys.push(new Headers(options?.headers).get("x-n8n-api-key"));
    const answer = answers[asked.length - 1] ?? {};
    return Promise.resolve(answer instanceof Response ? answer : Response.json(answer));
  };
  return { n8n: { url: "https://n8n.example/base", key: "made-up", fetch: load }, asked, keys };
}

describe("fetchRuns", () => {
  it("asks for successful runs with their data, page by page", async () => {
    const { n8n, asked, keys } = fakeN8n(
      { data: Array(20).fill(1), nextCursor: "more" },
      { data: [2, 3], nextCursor: null }
    );
    expect(await fetchRuns(n8n, { workflow: "abc", limit: 25 })).toHaveLength(22);
    expect(asked.map(({ pathname }) => pathname)).toEqual(Array(2).fill("/base/api/v1/executions"));
    expect(asked.map(({ searchParams }) => Object.fromEntries(searchParams))).toEqual([
      { includeData: "true", status: "success", limit: "20", workflowId: "abc" },
      { includeData: "true", status: "success", limit: "5", workflowId: "abc", cursor: "more" }
    ]);
    expect(keys).toEqual(["made-up", "made-up"]);
  });

  it("names the address when nobody answers there", async () => {
    const fetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(
      fetchRuns({ url: "https://n8n.example/home", key: "made-up", fetch }, { limit: 1 })
    ).rejects.toThrow(/^No answer from https:\/\/n8n\.example\. Is this the exact address/u);
  });

  it("stops when it has enough", async () => {
    const { n8n, asked } = fakeN8n({ data: [1, 2], nextCursor: "more" });
    expect(await fetchRuns(n8n, { limit: 2 })).toEqual([1, 2]);
    expect(asked).toHaveLength(1);
  });

  it.each([
    [new Response("", { status: 401 }), "does not know this API key"],
    [new Response("", { status: 403 }), "execution:read"],
    [new Response("", { status: 404 }), "no API at this address"],
    [new Response("", { status: 500 }), "status 500"],
    [new Response("<html>"), "does not answer like n8n"],
    [{ message: "hi" }, "does not answer like n8n"]
  ])("says what is wrong", async (answer, expected) => {
    await expect(fetchRuns(fakeN8n(answer).n8n, { limit: 1 })).rejects.toThrow(expected);
  });
});
