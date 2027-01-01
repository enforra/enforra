import { describe, expect, it } from "vitest";
import { deterministicHash } from "../src/index.js";

describe("deterministicHash", () => {
  it("does not care about the order of the keys", () => {
    expect(deterministicHash({ name: "fs.read", version: 1 })).toBe(
      deterministicHash({ version: 1, name: "fs.read" })
    );
  });

  it("does not care about the order of the keys in objects inside of objects", () => {
    const first = { tool: { name: "fs.read", limits: { bytes: 1024, calls: 10 } } };
    const second = { tool: { limits: { calls: 10, bytes: 1024 }, name: "fs.read" } };

    expect(deterministicHash(first)).toBe(deterministicHash(second));
  });

  it("does not care about the order of the keys in objects inside of a list", () => {
    expect(deterministicHash([{ a: 1, b: 2 }, { c: 3 }])).toBe(
      deterministicHash([{ b: 2, a: 1 }, { c: 3 }])
    );
  });

  it("does care about the order of a list", () => {
    expect(deterministicHash(["read", "write"])).not.toBe(deterministicHash(["write", "read"]));
    expect(deterministicHash([1, 2, 3])).not.toBe(deterministicHash([3, 2, 1]));
  });

  it("tells a number and the same number as text apart", () => {
    expect(deterministicHash(1)).not.toBe(deterministicHash("1"));
    expect(deterministicHash({ limit: 1 })).not.toBe(deterministicHash({ limit: "1" }));
  });

  it("tells different values apart", () => {
    expect(deterministicHash({ name: "fs.read" })).not.toBe(
      deterministicHash({ name: "fs.write" })
    );
    expect(deterministicHash(true)).not.toBe(deterministicHash(false));
    expect(deterministicHash("")).not.toBe(deterministicHash({}));
    expect(deterministicHash({})).not.toBe(deterministicHash([]));
  });

  it("gives the same hash for the same value every time", () => {
    const value = { name: "fs.read", permissions: ["read"], limits: { bytes: 1024 } };

    expect(deterministicHash(value)).toBe(deterministicHash(value));
    expect(deterministicHash(value)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives an empty text for null and for undefined", () => {
    expect(deterministicHash(null)).toBe("");
    expect(deterministicHash(undefined)).toBe("");
  });

  it("still hashes a null that sits inside an object", () => {
    expect(deterministicHash({ description: null })).not.toBe(deterministicHash({}));
    expect(deterministicHash({ description: null })).toBe(deterministicHash({ description: null }));
  });
});
