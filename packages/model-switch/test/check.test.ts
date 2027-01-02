import { describe, expect, it } from "vitest";
import { check, verdictOf, type Checked, type Finding } from "../src/check.js";
import { claudeSays, fakeClaude } from "./fake-claude.js";
import { calls, fakeOpenAi, refuses, says, type Asked } from "./fake-openai.js";
import { savedRun } from "./runs.js";

const PAY = { order: "A-1", amount: 42 };
/** A model that does this, one turn after the other, in each conversation. */
const model =
  (...turns: Response[]) =>
  (asked: Asked) => {
    const done = (asked.body.messages as Array<{ role: string }>).filter(
      ({ role }) => role === "assistant"
    ).length;
    return (turns[done] ?? says("Done.")).clone();
  };
const same = model(calls(["find_order", { order: "A-1" }]), calls(["refund_order", PAY]));

describe("check", () => {
  it("says nothing when the new model does the same", async () => {
    const { connection, asked } = fakeOpenAi(same);
    const seen: string[] = [];
    const [one] = await check(connection, [savedRun()], {
      to: "new",
      tries: 2,
      onDone: (done, all) => seen.push(`${done}/${all}`)
    });
    expect(one && verdictOf(one)).toBe("same");
    expect(one?.findings).toEqual([]);
    expect([asked.length, seen]).toEqual([6, ["1/1"]]);
  });

  it("takes the average of the tokens of all tries", async () => {
    let written = 0;
    const { connection } = fakeOpenAi(() =>
      Response.json({
        choices: [{ message: { content: "Done." } }],
        usage: { prompt_tokens: 100, completion_tokens: (written += 10) }
      })
    );
    const [one] = await check(connection, [savedRun()], { to: "new", tries: 3 });
    expect(one?.tokens).toEqual({ in: 100, out: 20 });
  });

  it("counts in how many tries something is different", async () => {
    let conversations = 0;
    const { connection } = fakeOpenAi((asked) => {
      const isFirst = (asked.body.messages as unknown[]).length === 2;
      if (isFirst) conversations += 1;
      return conversations === 1 ? says("I have handed it to a person.") : same(asked);
    });
    const [one] = await check(connection, [savedRun()], { to: "new", tries: 3 });
    expect(one && verdictOf(one)).toBe("different");
    expect(one?.findings.map(({ words, times }) => [words, times])).toEqual([
      ['no longer calls refund_order (order: "A-1", amount: 42)', 1],
      ['no longer calls find_order (order: "A-1")', 1]
    ]);
    expect(one?.example).toMatchObject({ steps: [], answer: "I have handed it to a person." });
  });

  it("asks the old model at its own address", async () => {
    const [now, old] = [fakeClaude(claudeSays("Done.")), fakeOpenAi(says("Done."))];
    await check(now.connection, [savedRun()], {
      to: "claude-sonnet-5-6",
      from: "gpt-4o",
      fromConnection: old.connection,
      tries: 1
    });
    expect([now, old].map(({ asked }) => asked.map(({ body }) => body.model))).toEqual([
      ["claude-sonnet-5-6"],
      ["gpt-4o"]
    ]);
  });

  it("what the old model does as well when it is asked again is not the fault of the new one", async () => {
    const { connection, asked } = fakeOpenAi(says("Shall I refund it?"));
    const [one] = await check(connection, [savedRun()], { to: "new", from: "old", tries: 1 });
    expect(one && verdictOf(one)).toBe("same");
    expect(one?.findings.every(({ isOldToo }) => isOldToo)).toBe(true);
    expect(asked.map(({ body }) => body.model)).toEqual(["new", "old"]);
  });

  it("another customer is another difference, also when it reads the same", async () => {
    const pay = (order: string, amount: number): [string, { order: string; amount: number }] => [
      "refund_order",
      { order, amount }
    ];
    const run = savedRun({
      steps: [
        { tool: "refund_order", args: pay("A", 42)[1], answer: "[]" },
        { tool: "refund_order", args: pay("B", 42)[1], answer: "[]" }
      ]
    });
    const turns = (asked: Asked): Response =>
      asked.body.model === "new"
        ? model(calls(pay("A", 50), pay("B", 42)))(asked)
        : model(calls(pay("A", 42), pay("B", 50)))(asked);
    const [one] = await check(fakeOpenAi(turns).connection, [run], {
      to: "new",
      from: "old",
      tries: 1
    });
    expect(one && verdictOf(one)).toBe("different");
    expect(one?.findings).toMatchObject([
      { words: 'refund_order (order: "A", amount: 42): "amount" is 50 and not 42', isOldToo: false }
    ]);
  });

  it("an answer that breaks off is no answer, even where the agent had nothing to do", async () => {
    const half = Response.json({
      choices: [{ finish_reason: "length", message: { content: "We ship to" } }]
    });
    const run = savedRun({ steps: [] });
    const [one] = await check(fakeOpenAi(half).connection, [run], { to: "new", tries: 1 });
    expect(one && verdictOf(one)).toBe("different");
    expect(one?.findings.map(({ words }) => words)).toEqual([
      "breaks off, because the limit of tokens is reached"
    ]);
    const [old] = await check(fakeOpenAi(half).connection, [run], {
      to: "new",
      from: "old",
      tries: 1
    });
    expect(old && verdictOf(old)).toBe("same");
  });

  it("does not judge what came after a question that nobody has an answer to", async () => {
    const { connection } = fakeOpenAi(model(calls(["find_order", { order: "Z-9" }])));
    const [one] = await check(connection, [savedRun()], { to: "new", tries: 2 });
    expect(one && verdictOf(one)).toBe("unsure");
  });

  it("a model that does not stop, and one that cannot be asked", async () => {
    const [endless] = await check(
      fakeOpenAi(calls(["refund_order", PAY])).connection,
      [savedRun()],
      { to: "new", tries: 1 }
    );
    expect(endless?.findings.map(({ words }) => words)).toContain("does not come to an end");
    const [lost] = await check(
      fakeOpenAi(refuses("no such model", null, 404)).connection,
      [savedRun()],
      { to: "new", tries: 1 }
    );
    expect(lost).toMatchObject({ error: "no such model", findings: [] });
    expect(lost && verdictOf(lost)).toBe("unknown");
  });

  it("keeps the order of the runs, however long each one takes", async () => {
    const runs = Array.from({ length: 9 }, (_, index) => savedRun({ id: String(index) }));
    const results = await check(fakeOpenAi(same).connection, runs, {
      to: "new",
      tries: 1,
      atOnce: 3
    });
    expect(results.map(({ run }) => run.id)).toEqual(runs.map(({ id }) => id));
  });
});

describe("verdictOf", () => {
  const finding = (changes: Partial<Finding>): Finding => ({
    weight: "action",
    words: "x",
    id: "x",
    times: 1,
    isOldToo: false,
    ...changes
  });
  const checked = (changes: Partial<Checked>): Checked => ({
    run: savedRun(),
    tries: 1,
    findings: [],
    refusals: [],
    isUnsure: false,
    ...changes
  });
  it.each([
    [{}, "same"],
    [{ findings: [finding({ weight: "small" })] }, "small"],
    [{ findings: [finding({ isOldToo: true })] }, "same"],
    [{ findings: [finding({})] }, "different"],
    [{ findings: [finding({})], isUnsure: true }, "unsure"],
    [{ findings: [finding({})], refusals: [{ setting: "temperature", message: "" }] }, "stops"],
    [{ error: "no" }, "unknown"]
  ] as Array<[Partial<Checked>, string]>)("%#: %s", (changes, expected) => {
    expect(verdictOf(checked(changes))).toBe(expected);
  });
});
