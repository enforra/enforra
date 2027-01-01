import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readRuns, readTalk } from "../src/n8n.js";
import { isObject, type Json } from "../src/values.js";

/** Three runs of an agent with gpt-4o in n8n 2.50.23. Customers and orders are made up. */
const saved = (): { data: Json[] } =>
  JSON.parse(readFileSync(new URL("./fixtures/support-agent.json", import.meta.url), "utf8")) as {
    data: Json[];
  };
const runOf = (words: string) => {
  const run = readRuns(saved()).runs.find(({ talk }) =>
    talk.some(({ content }) => content.includes(words))
  );
  if (!run) throw new Error(`no run with ${words}`);
  return run;
};
/** Changes one place deep inside of a saved run. */
function change(execution: Json, path: string[], to: unknown): void {
  let place: unknown = execution;
  for (const step of path.slice(0, -1))
    place = isObject(place) || Array.isArray(place) ? (place as Json)[step] : undefined;
  (place as Json)[path.at(-1) ?? ""] = to;
}

describe("readRuns", () => {
  it("reads what was asked, what the agent did and what came back", () => {
    const run = runOf("very angry");
    expect(run).toMatchObject({
      workflow: "Lakeside support agent",
      agent: "Support agent",
      model: "gpt-4o",
      usesResponses: false,
      settings: { temperature: 0.2 }
    });
    expect(run.system).toMatch(/^You are the support agent/u);
    expect(run.talk).toEqual([
      {
        role: "user",
        content: "I am very angry!!! Order A-1009 is a scam. Refund me NOW or I call my lawyer."
      }
    ]);
    expect(run.tools.map(({ name, isReading }) => [name, isReading])).toEqual([
      ["find_order", true],
      ["refund_order", false],
      ["cancel_order", false],
      ["ask_a_person", false]
    ]);
    expect(run.steps.map(({ tool }) => tool)).toEqual(["find_order", "ask_a_person"]);
    expect(run.steps[0]).toMatchObject({
      args: { order: "A-1009" },
      answer: expect.stringContaining('"total":900') as string
    });
    expect(run.answer).toContain("forwarded your refund request");
  });

  it("finds both calls when the model has started them at once", () => {
    expect(runOf("both of my").steps.map(({ tool, args }) => [tool, args.order])).toEqual([
      ["find_order", "A-1001"],
      ["find_order", "A-1003"]
    ]);
  });

  it("takes the answer of the API, a list, and a single run", () => {
    const { data } = saved();
    expect(readRuns({ data }).runs).toHaveLength(3);
    expect(readRuns(data).runs).toHaveLength(3);
    expect(readRuns(data[0]).runs).toHaveLength(1);
  });

  it.each([[null], ["text"], [42], [{}], [[]], [[null, 7]], [{ data: [] }]])(
    "finds nothing in %j",
    (source) => {
      expect(readRuns(source).runs).toEqual([]);
    }
  );

  it("says why it leaves a run out", () => {
    const why = (path: string[], to: unknown): string[] => {
      const [execution] = saved().data;
      if (!execution) throw new Error("no run");
      change(execution, path, to);
      return readRuns(execution).skipped.map((one) => one.why);
    };
    const run = ["data", "resultData", "runData"];
    expect(why(run, {})).toEqual(["n8n has saved no data of this run"]);
    expect(why([...run, "OpenAI Chat Model"], [])).toEqual([
      "no call of a language model is saved for the agent"
    ]);
    expect(why([...run, "OpenAI Chat Model", "0", "inputOverride"], {})).toEqual([
      "the saved text does not show what was asked"
    ]);
    expect(
      why([...run, "Support agent", "0", "data"], { main: [[{ json: {} }, { json: {} }]] })
    ).toEqual(["the agent worked on several items in one run"]);
  });

  it("an agent that runs twice in a loop has two runs, each with its own calls", () => {
    const [execution] = saved().data;
    if (!execution) throw new Error("no run");
    const runData = ((execution.data as Json).resultData as Json).runData as Record<string, Json[]>;
    for (const name of Object.keys(runData)) {
      const again = (runData[name] ?? []).map((run) => ({
        ...run,
        executionIndex: Number(run.executionIndex) + 100
      }));
      runData[name] = [...(runData[name] ?? []), ...again];
    }
    const [first, second] = readRuns(execution).runs;
    expect(first?.steps.length).toBeGreaterThan(0);
    expect(second?.steps).toEqual(first?.steps);
  });

  it("does not use a box that is switched off", () => {
    const [execution] = saved().data;
    if (!execution) throw new Error("no run");
    const nodes = (execution.workflowData as Json).nodes as Json[];
    for (const node of nodes) if (node.name === "cancel_order") node.disabled = true;
    expect(readRuns(execution).runs[0]?.tools.map(({ name }) => name)).not.toContain(
      "cancel_order"
    );
  });
});

describe("readTalk", () => {
  it("keeps what was said before", () => {
    expect(
      readTalk(
        "System: Be kind.\nShort answers.\nHuman: Hi\nAI: Hello!\nHuman: Refund A-1,\nplease"
      )
    ).toEqual({
      system: "Be kind.\nShort answers.",
      talk: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
        { role: "user", content: "Refund A-1,\nplease" }
      ]
    });
  });

  it("finds nothing in an empty text", () =>
    expect(readTalk("")).toEqual({ system: "", talk: [] }));
});
