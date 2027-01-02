import { describe, expect, it } from "vitest";
import { play, SavedAnswers } from "../src/play.js";
import { calls, fakeOpenAi, says } from "./fake-openai.js";
import { savedRun } from "./runs.js";

describe("play", () => {
  it("gives the saved answers to the new model, and no real tool is asked", async () => {
    const { connection, asked } = fakeOpenAi(
      calls(["find_order", { order: "A-1" }]),
      calls(["refund_order", { order: "A-1", amount: 42 }]),
      says("Refunded.")
    );
    const played = await play(connection, savedRun(), "new-model");
    expect(played).toMatchObject({ answer: "Refunded.", refusals: [] });
    expect(
      played.steps.map(({ tool, answer, isUnanswered }) => [tool, answer, isUnanswered])
    ).toEqual([
      ["find_order", '[{"total":42}]', false],
      ["refund_order", '[{"refunded":42}]', false]
    ]);
    expect(new Set(asked.map(({ url }) => new URL(url).host))).toEqual(new Set(["models.example"]));
  });

  it("stops a model that never comes to an end", async () => {
    const { connection, asked } = fakeOpenAi(calls(["find_order", { order: "A-1" }]));
    expect(await play(connection, savedRun(), "new-model")).toMatchObject({
      cutOff: "does not come to an end",
      answer: ""
    });
    expect(asked).toHaveLength(12);
  });

  const withUsage = async (answer: Response, usage: Record<string, number>): Promise<Response> =>
    Response.json({ ...((await answer.json()) as Record<string, unknown>), usage });

  it("adds up the tokens of all calls, as chat", async () => {
    const { connection } = fakeOpenAi(
      await withUsage(calls(["find_order", { order: "A-1" }]), {
        prompt_tokens: 100,
        completion_tokens: 20
      }),
      await withUsage(says("Done."), { prompt_tokens: 130, completion_tokens: 5 })
    );
    expect((await play(connection, savedRun(), "new-model")).tokens).toEqual({ in: 230, out: 25 });
  });

  it("adds up the tokens of all calls, in the newer interface", async () => {
    const answer = (output: unknown[], input_tokens: number, output_tokens: number): Response =>
      Response.json({ status: "completed", output, usage: { input_tokens, output_tokens } });
    const call = { type: "function_call", call_id: "1", name: "find_order", arguments: "{}" };
    const { connection } = fakeOpenAi(answer([call], 100, 20), answer([], 130, 5));
    const played = await play(connection, savedRun({ usesResponses: true }), "new-model");
    expect(played.tokens).toEqual({ in: 230, out: 25 });
  });

  it("knows no tokens when one of the answers does not say them", async () => {
    const { connection } = fakeOpenAi(
      await withUsage(calls(["find_order", { order: "A-1" }]), {
        prompt_tokens: 100,
        completion_tokens: 20
      }),
      says("Done.")
    );
    expect(await play(connection, savedRun(), "new-model")).not.toHaveProperty("tokens");
  });
});

describe("SavedAnswers", () => {
  const ask = (
    tool: string,
    args: Record<string, unknown>,
    isReading: boolean,
    others = [savedRun()]
  ) => new SavedAnswers(savedRun(), others).take(tool, args, isReading);

  it("gives two answers to the same question in their order, and then the first one again", () => {
    const steps = ["open", "paid"].map((answer) => ({ tool: "status", args: {}, answer }));
    const answers = new SavedAnswers(savedRun({ steps }), []);
    expect([1, 2, 3].map(() => answers.take("status", {}, true).answer)).toEqual([
      "open",
      "paid",
      "open"
    ]);
  });

  it("looks into the other runs of the same workflow, and of no other", () => {
    const steps = [{ tool: "find_order", args: { order: "B-2" }, answer: "two" }];
    expect(ask("find_order", { order: "B-2" }, true, [savedRun({ steps })])).toEqual({
      answer: "two",
      isUnanswered: false
    });
    expect(
      ask("find_order", { order: "B-2" }, true, [savedRun({ steps, workflow: "Another shop" })])
    ).toMatchObject({ isUnanswered: true });
  });

  it("an action that nobody has an answer to counts as done, and a question stays open", () => {
    expect(ask("refund_order", { amount: 1 }, false)).toEqual({
      answer: '[{"ok":true}]',
      isUnanswered: false
    });
    expect(ask("find_order", { order: "?" }, true)).toMatchObject({
      isUnanswered: true,
      answer: expect.stringContaining("No answer") as string
    });
  });
});
