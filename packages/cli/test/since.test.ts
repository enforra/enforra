import { describe, expect, it } from "vitest";
import { parseIsoDate, parseSince, parseUntil } from "../src/since.js";

describe("parseSince", () => {
  const now = new Date("2026-06-12T12:00:00.000Z");

  it.each([
    ["30m", "2026-06-12T11:30:00.000Z"],
    ["24h", "2026-06-11T12:00:00.000Z"],
    ["7d", "2026-06-05T12:00:00.000Z"],
    ["1m", "2026-06-12T11:59:00.000Z"],
    ["0d", "2026-06-12T12:00:00.000Z"]
  ])("counts %s back from now", (input, expected) => {
    expect(parseSince(input, now).toISOString()).toBe(expected);
  });

  it.each(["2026-06-12", "2026-06-12T10:30:00Z"])(
    "keeps accepting the ISO date or timestamp %s",
    (input) => {
      expect(parseSince(input, now).toISOString()).toBe(new Date(input).toISOString());
    }
  );

  it.each([
    "24",
    "1.5h",
    "-1d",
    "yesterday",
    "12/06/2026",
    "2026-02-31",
    "100000000000000000000d",
    ""
  ])("refuses %j and names both forms", (input) => {
    expect(() => parseSince(input, now)).toThrow("--since must be a valid ISO date or timestamp");
    expect(() => parseSince(input, now)).toThrow(/30m, 24h or 7d/);
  });
});

describe("parseIsoDate", () => {
  it("accepts a date and a timestamp", () => {
    expect(parseIsoDate("2026-06-12").toISOString()).toBe("2026-06-12T00:00:00.000Z");
    expect(parseIsoDate("2026-06-12T10:30:00Z").toISOString()).toBe("2026-06-12T10:30:00.000Z");
  });

  it("refuses a relative duration and names the ISO form", () => {
    expect(() => parseIsoDate("24h")).toThrow("--since must be a valid ISO date or timestamp");
  });
});

describe("parseUntil", () => {
  const now = new Date("2026-06-12T12:00:00.000Z");

  it("reads a timestamp as it is", () => {
    expect(parseUntil("2026-06-12T11:00:00Z", now).toISOString()).toBe("2026-06-12T11:00:00.000Z");
  });

  it("reads a duration back from now", () => {
    expect(parseUntil("1d", now).toISOString()).toBe("2026-06-11T12:00:00.000Z");
  });

  it("reads a date without a time as the end of that day in UTC", () => {
    expect(parseUntil("2026-06-12", now).toISOString()).toBe("2026-06-12T23:59:59.999Z");
  });

  it("names --until in its error", () => {
    expect(() => parseUntil("yesterday", now)).toThrow("--until must be a valid ISO date");
  });
});
