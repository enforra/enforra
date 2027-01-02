import { describe, expect, it } from "vitest";
import { describeError } from "../src/errors.js";

describe("describeError", () => {
  it("gives a text that is no Error back as a text", () => {
    expect(describeError("plain text")).toBe("plain text");
    expect(describeError(42)).toBe("42");
  });

  it("gives only the message of an ordinary Error", () => {
    expect(describeError(new Error("file not found"))).toBe("file not found");
  });

  it("keeps the original error for missing non-policy paths or invalid policies", () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT", path: "audit.jsonl" });
    expect(describeError(missing, "report")).toBe("missing");
    expect(
      describeError(Object.assign(new Error("unknown file"), { code: "ENOENT" }), "lint")
    ).toBe("unknown file");
    const invalid = Object.assign(new Error("invalid policy"), {
      code: "EINVAL",
      path: "rules.yaml"
    });
    expect(describeError(invalid, "explain")).toBe("invalid policy");
  });

  it("names the file that an error is about, and only once", () => {
    const about = (error: Error) => Object.assign(error, { file: "cases.yaml" });
    const missing = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    expect(describeError(about(missing))).toMatch(
      /^There is no file cases\.yaml\. "npx @enforra\/cli init" makes a policy/
    );
    expect(describeError(about(new Error("EISDIR: illegal operation")))).toBe(
      "cases.yaml: EISDIR: illegal operation"
    );
    expect(describeError(about(new Error("cases.yaml has mistakes:\n  a: bad")))).toBe(
      "cases.yaml has mistakes:\n  a: bad"
    );
  });
});
