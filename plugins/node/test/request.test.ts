/** What is found out about the request behind a call. The same examples hold for the Python package. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { requestFacts } from "../src/request.js";

type Case = {
  name: string;
  args: Record<string, unknown>;
  asked: string[];
  answers: [tool: string, text: string][];
  facts: unknown;
};
const { cases } = JSON.parse(
  readFileSync(new URL("../../test-vectors/request.json", import.meta.url), "utf8")
) as { cases: Case[] };

for (const { name, args, asked, answers, facts } of cases) {
  test(name, () => {
    assert.deepEqual(
      requestFacts(args, { asked, answers: answers.map(([tool, text]) => ({ tool, text })) }),
      facts
    );
  });
}

test("a long conversation takes no time", () => {
  const answers = Array.from({ length: 200 }, (_, turn) => ({
    tool: "search",
    text: `${turn} ${"12 ".repeat(20_000)}`
  }));
  const began = performance.now();
  requestFacts(
    { id: "12 1", ids: Array.from({ length: 300 }, (_, turn) => `missing-${turn}`) },
    { asked: ["x".repeat(1_000_000)], answers }
  );
  assert.ok(performance.now() - began < 3_000, `${performance.now() - began} ms`);
});
