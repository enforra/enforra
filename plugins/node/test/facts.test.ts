/** The yes or no about texts, with the examples that the tests of all three plugins read. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { factsAbout } from "../src/facts.js";

const { texts } = JSON.parse(
  readFileSync(new URL("../../test-vectors/texts.json", import.meta.url), "utf8")
) as {
  texts: { contains: string | null; text: string | string[] }[];
};
const NAMES = ["credentials", "secrets", "payment_card", "bank_account", "government_id"];
const facts = (...found: string[]): Record<string, boolean> =>
  Object.fromEntries(NAMES.map((name) => [`contains_${name}`, found.includes(name)]));

for (const { contains, text: parts } of texts) {
  const text = [parts].flat().join("");
  test(`${contains ?? "nothing"}: ${JSON.stringify(text.slice(0, 40))}`, () => {
    const found =
      contains === "credentials" ? ["credentials", "secrets"] : contains ? [contains] : [];
    for (const one of [text, `Hello,\n${text}\nBye`])
      assert.deepEqual(factsAbout(["Hello", one]), facts(...found), one);
  });
}

test("nothing is found in no text", () => {
  assert.deepEqual(factsAbout([]), facts());
  assert.deepEqual(factsAbout(["", "\n"]), facts());
});
