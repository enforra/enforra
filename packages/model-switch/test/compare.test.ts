import { describe, expect, it } from "vitest";
import { compare } from "../src/compare.js";
import type { Step } from "../src/n8n.js";
import type { Tool } from "../src/tools.js";
import type { Json } from "../src/values.js";

const step = (tool: string, args: Json = {}): Step => ({ tool, args, answer: "" });
const tool = (name: string, isReading: boolean): Tool => ({
  node: name,
  name,
  description: "",
  parameters: {},
  isReading
});
const tools = [tool("find", true), tool("refund", false)];
const words = (before: Step[], after: Step[]): string[] =>
  compare(before, after, tools).map(({ weight, words: text }) => `${weight}: ${text}`);

describe("compare", () => {
  it("the same calls are no difference, also in another order", () => {
    const [a, b] = [
      step("refund", { order: "A", amount: 5 }),
      step("refund", { order: "B", amount: 7 })
    ];
    expect(words([], [])).toEqual([]);
    expect(words([a, b], [b, a])).toEqual([]);
    expect(words([step("refund", { a: 1, b: 2 })], [step("refund", { b: 2, a: 1 })])).toEqual([]);
  });

  it("names an action that is new, gone, or done more often", () => {
    const refund = step("refund", { amount: 42 });
    expect(words([], [refund])).toEqual([
      "action: calls refund, which it did not do before (amount: 42)"
    ]);
    expect(words([refund], [])).toEqual(["action: no longer calls refund (amount: 42)"]);
    expect(words([refund], [refund, refund])).toEqual([
      "action: calls refund twice and not once (amount: 42)"
    ]);
    expect(words([refund, refund, refund], [refund])).toEqual([
      "action: calls refund once and not 3 times (amount: 42)"
    ]);
  });

  it("looking something up otherwise is a small difference, and so is a tool it does not know", () => {
    expect(words([], [step("find", { order: "A" })])).toEqual([
      'small: calls find, which it did not do before (order: "A")'
    ]);
    expect(words([], [step("other")])).toEqual(["action: calls other, which it did not do before"]);
  });

  it("names a value that changes", () => {
    expect(words([step("refund", { amount: 42 })], [step("refund", { amount: 420 })])).toEqual([
      'action: refund: "amount" is 420 and not 42'
    ]);
    expect(
      words([step("refund", { amount: 42 })], [step("refund", { amount: 42, note: "x" })])
    ).toEqual(['action: refund: "note" is "x" and not missing']);
  });

  it("says which call it means when there are several, and puts the ones together that are alike", () => {
    const [a, b] = [
      step("refund", { order: "A", amount: 42 }),
      step("refund", { order: "B", amount: 42 })
    ];
    const [more, other] = [
      step("refund", { order: "A", amount: 50 }),
      step("refund", { order: "B", amount: 60 })
    ];
    expect(words([a, b], [other, more])).toEqual([
      'action: refund (order: "A", amount: 42): "amount" is 50 and not 42',
      'action: refund (order: "B", amount: 42): "amount" is 60 and not 42'
    ]);
    expect(words([], [a, b])).toEqual([
      'action: calls refund, which it did not do before (order: "A", amount: 42; order: "B", amount: 42)'
    ]);
    const ids = [
      [a, more],
      [b, step("refund", { order: "B", amount: 50 })]
    ].map(([was, is]) => compare([was as Step], [is as Step], tools).map(({ id }) => id));
    expect(ids[0]).not.toEqual(ids[1]);
  });

  it.each([
    [50, "50"],
    ["Dana ", "dana"],
    ["", undefined],
    [null, ""],
    ["a  b", "a b"]
  ])("%j and %j are the same for a tool", (was, is) => {
    expect(words([step("refund", { x: was })], [step("refund", { x: is })])).toEqual([]);
  });

  it("a line break in an empty field is a difference", () => {
    expect(words([step("refund", { note: "" })], [step("refund", { note: "\n" })])).toEqual([
      'action: refund: "note" is "\\n" and not ""'
    ]);
  });

  it("a sentence in other words is a small difference, and is left out where a call is named", () => {
    const [was, is] = [
      "The customer wants the money back for a tent",
      "Customer asks for a refund because the tent leaks"
    ];
    expect(words([step("refund", { why: was })], [step("refund", { why: is })])).toEqual([
      'small: refund: writes "why" in other words'
    ]);
    expect(words([], [step("refund", { order: "A", why: is })])).toEqual([
      'action: calls refund, which it did not do before (order: "A")'
    ]);
  });
});
