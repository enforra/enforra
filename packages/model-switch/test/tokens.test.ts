import { describe, expect, it } from "vitest";
import { averageOf, sumOf, tokensIn } from "../src/tokens.js";

describe("tokensIn", () => {
  it.each([
    [
      { read: 3, written: 0 },
      { in: 3, out: 0 }
    ],
    [{ read: 3 }, undefined],
    [{ read: 3, written: "5" }, undefined],
    [undefined, undefined]
  ])("takes two numbers or nothing: %j", (usage, expected) =>
    expect(tokensIn(usage, "read", "written")).toEqual(expected)
  );
});

describe("sumOf and averageOf", () => {
  const [one, two] = [
    { in: 10, out: 1 },
    { in: 20, out: 4 }
  ];

  it("adds up, and divides by how many there are", () => {
    expect(sumOf([one, two])).toEqual({ in: 30, out: 5 });
    expect(averageOf([one, two])).toEqual({ in: 15, out: 2.5 });
  });

  it("is not known when one is missing, or when there is none", () => {
    for (const list of [[one, undefined], []])
      expect([sumOf(list), averageOf(list)]).toEqual([undefined, undefined]);
  });
});
