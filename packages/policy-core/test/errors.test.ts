import { describe, expect, it } from "vitest";
import { describeError } from "../src/errors.js";

function withIssues(message: string, issues: unknown): Error {
  return Object.assign(new Error(message), { issues });
}

describe("describeError", () => {
  it("gives a text that is no Error back after the name of the file", () => {
    expect(describeError("plain text", "policy.yaml")).toBe("policy.yaml: plain text");
    expect(describeError(42, "policy.yaml")).toBe("policy.yaml: 42");
  });

  it("gives the message of an ordinary Error after the name of the file", () => {
    expect(describeError(new Error("bad indentation"), "policy.yaml")).toBe(
      "policy.yaml: bad indentation"
    );
  });

  it("gives one line for each issue under a heading", () => {
    const error = withIssues("validation failed", [
      { path: ["policies", 0, "match", "tool"], message: "patterns are not supported" },
      { path: ["version"], message: "is required" }
    ]);

    expect(describeError(error, "policy.yaml")).toBe(
      [
        "policy.yaml has mistakes:",
        "  policies[0].match.tool: patterns are not supported",
        "  version: is required"
      ].join("\n")
    );
  });

  it("writes a number in a path as an index and a name as a property", () => {
    const error = withIssues("x", [{ path: ["a", 1, 2, "b"], message: "bad" }]);

    expect(describeError(error, "policy.yaml")).toBe("policy.yaml has mistakes:\n  a[1][2].b: bad");
  });

  it("writes an empty path as file", () => {
    const error = withIssues("x", [{ path: [], message: "must be an object" }]);

    expect(describeError(error, "policy.yaml")).toBe(
      "policy.yaml has mistakes:\n  file: must be an object"
    );
  });

  it("leaves out an issue of a wrong form and keeps the others", () => {
    const error = withIssues("x", [
      "not an object",
      null,
      { path: "policies", message: "path is no list" },
      { path: ["a"], message: 5 },
      { path: ["ok"], message: "kept" }
    ]);

    expect(describeError(error, "policy.yaml")).toBe("policy.yaml has mistakes:\n  ok: kept");
  });

  it("gives the message when no issue is left", () => {
    expect(describeError(withIssues("validation failed", [{ nope: true }]), "policy.yaml")).toBe(
      "policy.yaml: validation failed"
    );
    expect(describeError(withIssues("validation failed", []), "policy.yaml")).toBe(
      "policy.yaml: validation failed"
    );
  });

  it("gives the message when issues is no list", () => {
    expect(describeError(withIssues("validation failed", "oops"), "policy.yaml")).toBe(
      "policy.yaml: validation failed"
    );
  });
});
