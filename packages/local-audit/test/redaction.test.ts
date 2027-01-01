import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { redactErrorMessage, redactPayload, REDACTED_VALUE } from "../src/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../test-vectors/redaction.json", import.meta.url), "utf8")
) as {
  keys: { hidden: string[]; shown: string[] };
  errorTexts: [string, string][];
  values: [string, string][];
};

describe("redaction, the same as in the Python package", () => {
  it.each(vectors.keys.hidden)("hides the field %s", (key) => {
    expect(redactPayload({ nested: [{ [key]: "value", other: 1 }] })).toEqual({
      nested: [{ [key]: REDACTED_VALUE, other: 1 }]
    });
  });

  it.each(vectors.keys.shown)("shows the field %s", (key) => {
    expect(redactPayload({ [key]: "value" })).toEqual({ [key]: "value" });
  });

  it.each(vectors.errorTexts)("error message: %s", (text, expected) => {
    expect(redactErrorMessage(text)).toBe(expected);
    expect(redactErrorMessage(expected)).toBe(expected); // the SDK and the log both do it
  });

  it.each(vectors.values)("text in an argument: %s", (text, expected) => {
    expect(redactPayload({ text })).toEqual({ text: expected });
  });
});

describe("values that JSON does not know", () => {
  it("writes dates, web addresses, maps, sets, large numbers and errors so that people can read them", () => {
    expect(
      redactPayload({
        when: new Date(0),
        url: new URL("https://a.example/x"),
        map: new Map<string, unknown>([
          ["a", 1],
          ["apiKey", "k"]
        ]),
        set: new Set(["x"]),
        large: 12345678901234567890n,
        bytes: new Uint8Array(3),
        error: new Error("password=hunter2")
      })
    ).toEqual({
      when: "1970-01-01T00:00:00.000Z",
      url: "https://a.example/x",
      map: { a: 1, apiKey: REDACTED_VALUE },
      set: ["x"],
      large: "12345678901234567890",
      bytes: "[3 bytes]",
      error: { name: "Error", message: `password=${REDACTED_VALUE}` }
    });
  });

  it("keeps an argument called __proto__", () => {
    const args: unknown = JSON.parse('{"__proto__": {"password": "p", "a": 1}, "b": 2}');
    expect(JSON.stringify(redactPayload(args))).toBe(
      `{"__proto__":{"password":"${REDACTED_VALUE}","a":1},"b":2}`
    );
  });

  it("does not follow an object that contains itself, and writes one that stands there twice twice", () => {
    const shared = { a: 1 };
    const loop: Record<string, unknown> = { first: shared, second: shared };
    loop.self = loop;
    expect(redactPayload(loop)).toEqual({ first: { a: 1 }, second: { a: 1 }, self: "[Circular]" });
  });

  it("stops at a hundred objects in each other", () => {
    let deep: unknown = "end";
    for (let level = 0; level < 5_000; level += 1) {
      deep = { deep };
    }
    expect(JSON.stringify(redactPayload(deep))).toContain("[Too deep]");
  });

  it("takes no longer for a text that was made to be slow", () => {
    const started = process.cpuUsage();
    redactErrorMessage("a-".repeat(100_000));
    redactErrorMessage(`token${"0".repeat(100_000)}`);
    redactErrorMessage("-----BEGIN PRIVATE KEY-----".repeat(5_000));
    for (const text of ["eyJ", "eyJ-", "sk-", 'password=\\"', 'password="\\\\', "token:"]) {
      redactPayload({ text: text.repeat(150_000 / text.length) });
      redactErrorMessage(text.repeat(150_000 / text.length));
    }
    // About a second is usual, and a slow computer needs two or three.
    // A pattern that looks at the same text again and again needs minutes.
    expect(process.cpuUsage(started).user).toBeLessThan(15_000_000);
  });
});
