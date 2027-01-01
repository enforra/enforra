/** What is found out about the request behind a call. The same examples hold for the Python package. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { requestFacts } from "../src/request.js";

type Case = {
  name: string;
  tool?: string;
  args: Record<string, unknown>;
  asked: string[];
  answers: [tool: string, text: string][];
  facts: unknown;
};
const { cases } = JSON.parse(
  readFileSync(new URL("../../test-vectors/request.json", import.meta.url), "utf8")
) as { cases: Case[] };

for (const { name, tool, args, asked, answers, facts } of cases) {
  test(name, () => {
    assert.deepEqual(
      requestFacts(
        args,
        { asked, answers: answers.map(([from, text]) => ({ tool: from, text })) },
        tool
      ),
      facts
    );
  });
}

test("a tool can have a hyphen in its name", () => {
  const namedIn = (tool: string): string | undefined =>
    requestFacts({}, { asked: [], answers: [{ tool: "read", text: `Use ${tool} now` }] }, tool)
      .named_in;
  for (const tool of [
    "export-customers",
    "export_customers",
    "exportCustomers",
    "Export-Customers"
  ])
    assert.equal(namedIn(tool), "text:read", tool);
  for (const tool of ["e-mail", "search", "x-y", "-search", "search-"])
    assert.equal(namedIn(tool), undefined, tool);
});

test("a long conversation takes no time", () => {
  const answers = Array.from({ length: 200 }, (_, turn) => ({
    tool: "search",
    text: `${turn} ${"12 ".repeat(20_000)}`
  }));
  const began = performance.now();
  requestFacts(
    { id: "12 1", ids: Array.from({ length: 300 }, (_, turn) => `missing-${turn}`) },
    { asked: ["x".repeat(1_000_000)], answers }
  );
  assert.ok(performance.now() - began < 15_000, `${performance.now() - began} ms`); // about two seconds on an idle computer
});

test("an address that was made to be slow takes no time", () => {
  const urls = [
    `https://${".".repeat(120_000)}x`,
    `www.${".".repeat(120_000)}x`,
    `https://${"a.".repeat(60_000)}`,
    `${"a.".repeat(60_000)}1`,
    `https://${"@".repeat(120_000)}`,
    "https://".repeat(15_000),
    `https:${"/".repeat(120_000)}`,
    `ftp:${"\\".repeat(120_000)}`,
    `ftp:${"/\\".repeat(60_000)}`,
    `1.${"0".repeat(120_000)}`,
    "1.0".repeat(40_000),
    `https://a${'"'.repeat(120_000)}b`,
    `${"@a.b".repeat(30_000)}/`,
    `${"a@".repeat(60_000)}a.bc/x`,
    `"${" ".repeat(120_000)}`,
    `https://a:${"1".repeat(120_000)}b`
  ];
  const began = performance.now();
  requestFacts(
    { urls },
    { asked: ["Open the page"], answers: [{ tool: "read_email", text: "x" }] }
  );
  assert.ok(performance.now() - began < 15_000, `${performance.now() - began} ms`); // well below one second on an idle computer
});

test("a site is only known when the address leads there, however it is written", () => {
  let seed = 20_270_101;
  const below = (most: number): number => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % most;
  };
  const parts = [
    "shop.example",
    "shop.example",
    "evil.example",
    ".",
    "@",
    "\\",
    "/",
    ":",
    ":80",
    '"',
    "'",
    ",",
    ";",
    "?",
    "#",
    "%2e",
    "\t",
    "\n",
    "\uFEFF",
    "\u3002",
    "\u00AD",
    "(",
    ")",
    "[",
    "]",
    "<",
    ">",
    "!",
    "*",
    "-",
    "_",
    "a",
    "www.",
    "//",
    " ",
    "10.0.0.7",
    "[2001:db8::1]",
    ".evil.example",
    " @",
    "@evil.example"
  ];
  const starts = [
    "https://",
    "http://",
    "https:",
    "https:/",
    "https:///",
    "https:\\\\",
    "HTTPS://",
    " https://",
    "www.",
    ""
  ];
  let known = 0;
  for (let turn = 0; turn < 40_000; turn += 1) {
    const start = starts[below(starts.length)] ?? "";
    const url =
      start + Array.from({ length: 1 + below(5) }, () => parts[below(parts.length)]).join("");
    if (
      requestFacts({ url }, { asked: ["Look at shop.example"], answers: [] }).known_sites.length ===
      0
    )
      continue;
    known += 1;
    // Some tools put the https:// in front themselves.
    for (const address of [url, `https://${url}`]) {
      if (URL.canParse(address) && /^(?:https?|wss?|ftp):$/u.test(new URL(address).protocol)) {
        const site = new URL(address).hostname.replace(/[^a-z0-9\]]+$/u, "");
        // What stands in front of it, as in "pay.shop.example", belongs to the same people. And nobody can own a site without a dot.
        assert.ok(
          /(?:^|\.)shop\.example$|^[^.:]*$/u.test(site),
          `${JSON.stringify(address)} leads to ${site}`
        );
      }
    }
  }
  assert.ok(known > 500, `only ${known} were known`);
});
