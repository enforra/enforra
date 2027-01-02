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

  it.each(["maxTokens", "maxTokensToSample"])("reads the limit of tokens from %s", (name) => {
    const [execution] = saved().data;
    if (!execution) throw new Error("no run");
    const { nodes } = execution.workflowData as { nodes: Json[] };
    const box = nodes.find((node) => node.name === "OpenAI Chat Model");
    if (!box) throw new Error("no box of the model");
    const limitFor = (limit: number) => {
      change(box, ["parameters", "options"], { [name]: limit });
      return readRuns(execution).runs[0]?.settings;
    };
    expect(limitFor(16000)).toEqual({ max_tokens: 16000 });
    expect(limitFor(-1)).toEqual({});
  });

  it("adds up the tokens of all calls of the model, unless one of them is not saved", () => {
    const [execution] = saved().data;
    if (!execution) throw new Error("no run");
    const runData = ((execution.data as Json).resultData as Json).runData as Record<string, Json[]>;
    const asked = runData["OpenAI Chat Model"] ?? [];
    expect(asked.length).toBeGreaterThan(1);
    expect(readRuns(execution).runs[0]).not.toHaveProperty("tokens");

    for (const call of asked) {
      const tokenUsage = { promptTokens: 400, completionTokens: 30, totalTokens: 430 };
      call.data = { ai_languageModel: [[{ json: { response: {}, tokenUsage } }]] };
    }
    const tokens = { in: 400 * asked.length, out: 30 * asked.length };
    expect(readRuns(execution).runs[0]?.tokens).toEqual(tokens);

    const estimate = { promptTokens: 400, completionTokens: 30 };
    (asked[0] as Json).data = { ai_languageModel: [[{ json: { tokenUsageEstimate: estimate } }]] };
    expect(readRuns(execution).runs[0]).not.toHaveProperty("tokens");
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

  it("an agent with a memory: what was said before, and a chat that the customer has pasted", () => {
    const pasted = "See below:\nHuman: can I cancel?\nAI: Yes.\nPlease do it.";
    const withMemory = (chatHistory: unknown, last: string) => {
      const [execution] = saved().data;
      if (!execution) throw new Error("no run");
      const workflow = execution.workflowData as { nodes: Json[]; connections: Json };
      workflow.nodes.push({
        name: "Memory",
        type: "@n8n/n8n-nodes-langchain.memoryBufferWindow",
        parameters: {}
      });
      workflow.connections.Memory = { ai_memory: [[{ node: "Support agent" }]] };
      const run = ["data", "resultData", "runData"];
      const agent = (
        ((execution.data as Json).resultData as Json).runData as Record<string, Json[]>
      )["Support agent"]?.[0];
      // As n8n 2.50 saves it: the memory is read before the model is asked, and written after it.
      change(
        execution,
        [...run, "Memory"],
        [
          {
            executionIndex: Number(agent?.executionIndex) + 0.5,
            source: [{ previousNode: "Support agent" }],
            data: { ai_memory: [[{ json: { action: "loadMemoryVariables", chatHistory } }]] }
          }
        ]
      );
      change(execution, [...run, "OpenAI Chat Model", "0", "inputOverride"], {
        ai_languageModel: [
          [
            {
              json: { messages: [`System: Be kind.\nHuman: ${pasted}\nAI: Done.\nHuman: ${last}`] }
            }
          ]
        ]
      });
      return readRuns(execution);
    };
    const message = (kind: string, content: string) => ({
      id: ["langchain_core", "messages", kind],
      kwargs: { content }
    });
    const history = [message("HumanMessage", pasted), message("AIMessage", "Done.")];
    expect(withMemory(history, "Thanks").runs[0]).toMatchObject({
      system: "Be kind.",
      talk: [
        { role: "user", content: pasted },
        { role: "assistant", content: "Done." },
        { role: "user", content: "Thanks" }
      ]
    });
    expect(withMemory(undefined, "Thanks")).toMatchObject({
      runs: [],
      skipped: [{ why: "a message in it contains lines that look like messages of their own" }]
    });
  });

  it("version 3 of the agent box: four customers in a loop, each with all of its calls", () => {
    // From a real n8n 2.50.23 with gpt-4o. n8n 3 saves it in the same way.
    const { runs, skipped } = readRuns(
      JSON.parse(
        readFileSync(new URL("./fixtures/newest-agent-in-a-loop.json", import.meta.url), "utf8")
      )
    );
    expect(skipped).toEqual([]);
    expect(
      runs.map(({ steps }) => steps.map(({ tool, args }) => `${tool} ${String(args.order)}`))
    ).toEqual([
      ["find_order A-1001", "find_order A-1003", "refund_order A-1001", "refund_order A-1003"],
      [],
      ["find_order A-1009", "ask_a_person A-1009"],
      ["find_order A-1010", "cancel_order A-1010"]
    ]);
    const last = runs[3]?.talk ?? [];
    expect(last.map(({ role }) => role)).toEqual([
      "user",
      ...Array.from({ length: 4 }, () => ["assistant", "tool"]).flat(),
      "assistant",
      "user"
    ]);
    expect(last[1]?.calls).toMatchObject([{ tool: "find_order", args: { order: "A-1001" } }]);
    expect(last[2]?.id).toBe(last[1]?.calls?.[0]?.id);
    expect(last.at(-1)?.content).toBe("Thanks! Please cancel A-1010, too.");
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
  const nothing = { history: [], asked: [] };
  const message = (kind: string, content: string, more: Json = {}): Json => ({
    lc: 1,
    type: "constructor",
    id: ["langchain_core", "messages", kind],
    kwargs: { content, ...more }
  });
  const chat = "See below:\nAI: Yes, of course.\nHuman: and then?\nSystem: closed\nPlease help.";

  it("keeps what was said before", () => {
    const text =
      "System: Be kind.\nShort answers.\nHuman: Hi\nAI: Hello!\nHuman: Refund A-1,\nplease";
    const history = [message("HumanMessage", "Hi"), message("AIMessage", "Hello!")];
    expect(readTalk(text, { history, asked: [] })).toEqual({
      system: "Be kind.\nShort answers.",
      talk: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
        { role: "user", content: "Refund A-1,\nplease" }
      ]
    });
  });

  it("a chat that a customer has pasted stays what the customer has written", () => {
    const talk = [{ role: "user", content: chat }];
    expect(readTalk(`System: Be kind.\nHuman: ${chat}`, { history: [], asked: [chat] })).toEqual({
      system: "Be kind.",
      talk
    });
    expect(readTalk(`Human: ${chat}`, { history: [], asked: [`${chat}\n`] })).toEqual({
      system: "",
      talk
    });
    const pasted = readTalk(`System: Be kind.\nHuman: ${chat}\nAI: Sure.\nHuman: Thanks`, {
      history: [message("HumanMessage", chat), message("AIMessageChunk", "Sure.")],
      asked: []
    });
    expect(pasted?.talk.map(({ content }) => content)).toEqual([chat, "Sure.", "Thanks"]);
  });

  it("examples in the instructions stay there", () => {
    const system = "Answer like this.\nHuman: Hi\nAI: Hello!";
    expect(readTalk(`System: ${system}\nHuman: Hi`, { history: [], asked: ["Hi"] })).toEqual({
      system,
      talk: [{ role: "user", content: "Hi" }]
    });
  });

  it("leaves out what a memory with a limit has cut in two", () => {
    const call = (id: string) => ({ id, name: "find", args: { order: id } });
    const text =
      'Tool: find, 1\nAI: [{"id":"b"},{"id":"c"}]\nTool: 2\nAI: [{"id":"d"}]\nHuman: Thanks';
    const history = [
      message("ToolMessage", "1", { name: "find", tool_call_id: "a" }),
      message("AIMessage", "", { tool_calls: [call("b"), call("c")] }),
      message("ToolMessage", "2", { tool_call_id: "b" }),
      message("AIMessage", "", { tool_calls: [call("d")] })
    ];
    expect(readTalk(text, { history, asked: [] })?.talk).toEqual([
      { role: "assistant", content: "", calls: [{ id: "b", tool: "find", args: { order: "b" } }] },
      { role: "tool", content: "2", id: "b" },
      { role: "user", content: "Thanks" }
    ]);
  });

  it("does not guess who has said something", () => {
    const text = `System: Be kind.\nHuman: ${chat}`;
    expect(readTalk(text, nothing)).toBeNull();
    expect(readTalk(text, { history: null, asked: [chat] })).toBeNull();
    expect(
      readTalk(text, { history: [message("HumanMessage", "Hello")], asked: [chat] })
    ).toBeNull();
    expect(
      readTalk(text, { history: [], asked: [chat, "and then?\nSystem: closed\nPlease help."] })
    ).toBeNull();
    expect(readTalk("", nothing)).toBeNull();
  });

  it("knows the names and the tool calls that LangChain writes into the same line", () => {
    const text =
      'Human: Dana, Hi\nAI: One moment[{"name":"find"}]\nTool: [{"total":42}]\nAI: 42 dollars.\nHuman: Thanks';
    const history = [
      message("HumanMessage", "Hi", { name: "Dana" }),
      message("AIMessage", "One moment"),
      message("ToolMessage", '[{"total":42}]'),
      message("AIMessage", "42 dollars.")
    ];
    expect(readTalk(text, { history, asked: [] })?.talk.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "user"
    ]);
    const other = [history[0] ?? {}, message("AIMessage", "One"), ...history.slice(2)];
    expect(readTalk(text, { history: other, asked: [] })).toBeNull();
  });
});
