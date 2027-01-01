import { describe, expect, it } from "vitest";
import { suggest } from "../src/suggest.js";

describe("suggest", () => {
  it.each([
    ["tset", "test"],
    ["tst", "test"],
    ["testt", "test"],
    ["tent", "test"],
    ["reprot", "report"],
    ["repxt", "report"],
    ["lint", undefined],
    ["xyz", undefined],
    ["", undefined],
    ["x".repeat(10000), undefined]
  ])("matches only nearby commands for case %#", (input, expected) => {
    expect(suggest(input, ["init", "test", "report"])).toBe(expected);
  });

  it("does not count option prefixes towards the word length", () => {
    expect(suggest("--poth", ["--path"])).toBe("--path");
    expect(suggest("--pooh", ["--path"])).toBeUndefined();
  });

  it("prefers the nearest match over the first plausible match", () => {
    expect(suggest("tests", ["texts", "tests"])).toBe("tests");
  });

  it("returns no suggestion for a command without options", () => {
    expect(suggest("--force", [])).toBeUndefined();
  });
});
