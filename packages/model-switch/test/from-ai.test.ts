import { describe, expect, it } from "vitest";
import { askedIn } from "../src/from-ai.js";

describe("askedIn", () => {
  it.each([
    [
      "$fromAI('amount', 'How much', 'number')",
      { key: "amount", description: "How much", type: "number", isOptional: false }
    ],
    ['$fromAI("amount")', { key: "amount", description: "", type: "string", isOptional: false }],
    [
      "={{ /*n8n-auto-generated-fromAI-override*/ $fromAI('Subject', ``, 'string') }}",
      { key: "Subject", description: "", type: "string", isOptional: false }
    ],
    [
      "$FROMAI ( 'day' , 'The day (Monday, Tuesday)' , 'String' )",
      { key: "day", description: "The day (Monday, Tuesday)", type: "string", isOptional: false }
    ],
    [
      "$fromAI('note', 'It\\'s a note, or empty', 'string', 'none')",
      { key: "note", description: "It's a note, or empty", type: "string", isOptional: true }
    ],
    ["$fromAI('x', '', 'date')", { key: "x", description: "", type: "string", isOptional: false }]
  ])("reads %s", (text, expected) => {
    expect(askedIn(text)).toEqual([expected]);
  });

  it("finds every call, and nothing in other texts", () => {
    expect(
      askedIn("{{ $fromAI('a') }} and {{ $fromAI('b', '', 'json') }}").map(({ key, type }) => [
        key,
        type
      ])
    ).toEqual([
      ["a", "string"],
      ["b", "json"]
    ]);
    for (const text of ["", "fromAI('a')", "$fromAI()", "$fromAI('a', 'never closed"])
      expect(askedIn(text)).toEqual([]);
  });
});
