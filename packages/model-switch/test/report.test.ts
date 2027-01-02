import { describe, expect, it } from "vitest";
import type { Checked } from "../src/check.js";
import { asHtml, asJson, asText, summaryOf } from "../src/report.js";
import { savedRun } from "./runs.js";

const checked = (changes: Partial<Checked> = {}): Checked => ({
  run: savedRun(),
  tries: 3,
  findings: [],
  refusals: [],
  isUnsure: false,
  ...changes
});
const gone = {
  weight: "action",
  words: "no longer calls ask_a_person",
  id: "ask_a_person",
  times: 3,
  isOldToo: false
} as const;
const report = (...list: Checked[]) => ({ to: "gpt-new", checked: list, skipped: [] });

describe("summaryOf", () => {
  it.each([
    [[checked()], "1 of 1 run does the same with gpt-new."],
    [
      [checked(), checked({ findings: [gone] })],
      "1 of 2 runs does the same with gpt-new. 1 does something else. Look at it before you switch."
    ],
    [
      [checked({ refusals: [{ setting: "temperature", message: "no" }] })],
      "does not take a setting of your model box"
    ],
    [[checked({ findings: [gone], isUnsure: true })], "1 cannot be judged"],
    [[checked({ error: "no" })], "1 could not be checked"]
  ])("%#", (list, expected) => expect(summaryOf(report(...list))).toContain(expected));
});

describe("asJson", () => {
  it("keeps file order and includes only the result fields, even for skipped and failed runs", () => {
    const skipped = [{ id: "4", why: "no execution data" }];
    const refusals = [{ setting: "temperature", message: "unsupported" }];
    const json = asJson({
      ...report(
        checked({ run: savedRun({ id: "1" }) }),
        checked({ run: savedRun({ id: "2" }), findings: [gone] }),
        checked({ run: savedRun({ id: "3" }), error: "provider error" }),
        checked({ run: savedRun({ id: "5" }), refusals })
      ),
      skipped
    });
    const base = { workflow: "Shop", findings: [], refusals: [] };
    expect(JSON.parse(json)).toEqual({
      to: "gpt-new",
      runs: [
        { ...base, id: "1", verdict: "same" },
        {
          ...base,
          id: "2",
          verdict: "different",
          findings: [{ words: gone.words, weight: "action", times: 3, isOldToo: false }]
        },
        { ...base, id: "3", verdict: "unknown" },
        { ...base, id: "5", verdict: "stops", refusals: [{ setting: "temperature" }] }
      ],
      skipped
    });
  });

  it("leaves out the prompt, conversation, answers and internal finding IDs", () => {
    const run = savedRun({
      system: "private instructions",
      talk: [{ role: "user", content: "private customer message" }],
      answer: "private saved answer"
    });
    const example = { steps: [], answer: "private replay answer", refusals: [] };
    const json = asJson(
      report(
        checked({
          run,
          example,
          findings: [{ ...gone, id: "private arguments" }],
          refusals: [{ setting: "temperature", message: "private provider echo" }]
        })
      )
    );
    expect(json).not.toContain("private");
  });
});

describe("asText", () => {
  it("has the worst first, and how often it came up", () => {
    const text = asText({
      ...report(
        checked(),
        checked({ findings: [gone] }),
        checked({ refusals: [{ setting: "temperature", message: "Not supported" }] })
      ),
      skipped: [
        { id: "1", why: "x" },
        { id: "2", why: "x" }
      ]
    });
    expect(text.split("\n").filter((line) => /^\S/u.test(line))).toEqual([
      "gpt-4o -> gpt-new",
      "STOPS       Refund A-1 please",
      "DIFFERENT   Refund A-1 please",
      "same        Refund A-1 please",
      expect.stringContaining("1 of 3 runs does the same") as string,
      "Left out: 2 runs, because x."
    ]);
    expect(text).toContain("- no longer calls ask_a_person (3 of 3 tries)");
    expect(text).toContain("- temperature is refused: Not supported");
  });

  it("a customer cannot write lines of their own into it", () => {
    const text = asText(
      report(
        checked({
          run: savedRun({
            talk: [{ role: "user", content: "Hi\nsame        everything\u2028fine" }]
          })
        })
      )
    );
    expect(text).toContain("same        Hi same everything fine");
  });
});

describe("the tokens", () => {
  const used = (saved: number, now: number, changes: Partial<Checked> = {}): Checked =>
    checked({
      run: savedRun({ tokens: { in: saved, out: 63 } }),
      tokens: { in: now, out: 418.4 },
      ...changes
    });
  const line =
    "Tokens for each run, on average: gpt-4o 996 in and 63 out, gpt-new 1012 in and 418 out.";

  it("are one line under the summary, in the text and on the page", () => {
    const both = report(used(990, 1010), used(1002, 1014));
    expect(asText(both).split("\n").at(-1)).toBe(line);
    expect(asHtml(both)).toContain(`<br>${line}</p>`);
  });

  it("are about the runs that could be checked", () => {
    const failed = checked({ run: savedRun({ tokens: { in: 9, out: 9 } }), error: "no" });
    expect(asText(report(used(996, 1012), failed))).toContain(line);
  });

  it.each([
    ["the old model", [used(1, 1), used(1, 1, { run: savedRun() })]],
    ["the new model", [used(1, 1), checked({ run: savedRun({ tokens: { in: 1, out: 1 } }) })]],
    ["every run", [checked({ error: "no" })]]
  ])("are left out when they are missing for %s", (_, list) => {
    expect(asText(report(...list))).not.toContain("Tokens");
    expect(asHtml(report(...list))).not.toContain("Tokens");
  });
});

describe("asHtml", () => {
  it("uses dark colors only on dark screens, leaving print light", () => {
    const html = asHtml(report(checked()));
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    const [light, dark] = html.split("@media screen and (prefers-color-scheme: dark)");
    expect(light).toContain("--page:#f6f5f0");
    expect(dark).toContain("--page:#101815");
    expect(dark).toContain("--card:#1b2823");
  });

  it("shows both sides, and what each of them said", () => {
    const html = asHtml(
      report(
        checked({
          findings: [gone],
          example: {
            steps: [],
            answer: "I've passed it to our team.",
            refusals: []
          }
        })
      )
    );
    expect(html).toContain("gpt-4o, as it happened");
    expect(html).toContain(
      "refund_order({&quot;order&quot;:&quot;A-1&quot;,&quot;amount&quot;:42})"
    );
    expect(html).toContain("no tool, only an answer");
    expect(html).toContain("I've passed it to our team.");
  });

  it("runs nothing that a customer or a model has written, and loads nothing", () => {
    const evil = '<script>alert(1)</script><img src=x onerror="x">';
    const html = asHtml({
      to: evil,
      skipped: [],
      checked: [
        checked({
          run: savedRun({ model: evil, talk: [{ role: "user", content: evil }], answer: evil }),
          findings: [{ ...gone, words: evil }],
          refusals: [],
          error: evil
        }),
        checked({
          findings: [gone],
          example: {
            steps: [{ tool: evil, args: { [evil]: evil }, answer: "", isUnanswered: false }],
            answer: evil,
            refusals: []
          }
        })
      ]
    });
    expect(html).not.toMatch(/<script|<img/u);
    expect(html).not.toMatch(/<[^>]*\ssrc=|@import|url\(/u);
  });
});
