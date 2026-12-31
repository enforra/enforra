import { describe, expect, it } from "vitest";
import { parseCliOptions } from "../src/cli-options.js";

const files = ["--policy", "policy.yaml", "--cases", "cases.yaml"];

describe("options of the policy simulator", () => {
  it("reads the files and the flags", () => {
    expect(parseCliOptions([...files, "--trace"])).toEqual({
      policyPath: "policy.yaml",
      casesPath: "cases.yaml",
      trace: true,
      json: false
    });
  });

  it.each([
    ["a misspelled option", [...files, "--jsno"]],
    ["a second file from a pattern such as cases/*.yaml", [...files, "more-cases.yaml"]],
    ["the same option twice", [...files, "--cases", "more-cases.yaml"]],
    ["an option without its file", ["--policy", "--cases", "cases.yaml"]],
    ["a missing file", ["--policy", "policy.yaml"]]
  ])("refuses %s", (_name, args) => {
    expect(() => parseCliOptions(args)).toThrow();
  });
});
