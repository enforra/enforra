import { describe, expect, it } from "vitest";
import { ModelError, startConversation, type Opening } from "../src/model.js";
import type { Json } from "../src/values.js";
import { claudeCalls, claudeRefuses, claudeSays, fakeClaude, thinks } from "./fake-claude.js";
import { calls, fakeOpenAi, refuses, says, type Asked } from "./fake-openai.js";
import { savedRun } from "./runs.js";

const opening = (changes: Partial<Opening> = {}): Opening => ({
  ...savedRun(),
  model: "new-model",
  ...changes
});

describe("startConversation, as chat", () => {
  it("sends what the agent had, and the answers of the tools in the next turn", async () => {
    const { connection, asked } = fakeOpenAi(
      calls(["find_order", { order: "A-1" }]),
      says("Found it.")
    );
    const conversation = startConversation(
      connection,
      opening({ settings: { temperature: 0.2, json: true } })
    );

    expect(await conversation.next([])).toEqual({
      text: "",
      calls: [{ id: "call_0", tool: "find_order", args: { order: "A-1" } }]
    });
    expect(await conversation.next([{ id: "call_0", answer: "[1]" }])).toEqual({
      text: "Found it.",
      calls: []
    });

    expect(asked.map(({ url }) => url)).toEqual(
      Array(2).fill("https://models.example/v1/chat/completions")
    );
    expect(asked[0]?.headers.get("authorization")).toBe("Bearer sk-made-up");
    expect(asked[0]?.body).toMatchObject({
      model: "new-model",
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "You help customers." },
        { role: "user", content: "Refund A-1 please" }
      ]
    });
    expect((asked[0]?.body.tools as unknown[])[0]).toMatchObject({
      type: "function",
      function: { name: "find_order" }
    });
    expect((asked[1]?.body.messages as unknown[]).slice(2)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "call_0" }] },
      { role: "tool", tool_call_id: "call_0", content: "[1]" }
    ]);
  });

  it("takes the address with and without a slash at the end", async () => {
    for (const baseUrl of [
      "https://models.example/openai/v1",
      "https://models.example/openai/v1/"
    ]) {
      const { connection, asked } = fakeOpenAi(says("Hi"));
      await startConversation({ ...connection, baseUrl }, opening()).next([]);
      expect(asked[0]?.url).toBe("https://models.example/openai/v1/chat/completions");
    }
  });

  it("leaves out what the agent does not have", async () => {
    const { connection, asked } = fakeOpenAi(says("Hi"));
    await startConversation(connection, opening({ system: "", tools: [] })).next([]);
    expect(asked[0]?.body).toEqual({
      model: "new-model",
      messages: [{ role: "user", content: "Refund A-1 please" }]
    });
  });

  it("goes on without a setting that the new model refuses, and says so", async () => {
    const { connection, asked } = fakeOpenAi(
      refuses("Unsupported value: 'temperature'", "temperature"),
      refuses("Use 'max_completion_tokens' and not 'max_tokens'", "max_tokens"),
      says("Hi")
    );
    const conversation = startConversation(
      connection,
      opening({ settings: { temperature: 0.2, max_tokens: 100 } })
    );
    expect((await conversation.next([])).text).toBe("Hi");
    expect(conversation.refusals.map(({ setting }) => setting)).toEqual([
      "temperature",
      "max_tokens"
    ]);
    expect(asked[2]?.body).toMatchObject({ max_completion_tokens: 100 });
    expect(asked[2]?.body).not.toHaveProperty("temperature");
    expect(asked[2]?.body).not.toHaveProperty("max_tokens");
  });

  it.each([
    ["gpt-5.4-mini", "max_completion_tokens"],
    ["o4-mini", "max_completion_tokens"],
    ["gpt-5-chat-latest", "max_tokens"],
    ["gpt-4o", "max_tokens"],
    ["gpt-6-luna", "max_tokens"]
  ])("names the limit of tokens for %s as n8n does: %s", async (model, name) => {
    const { connection, asked } = fakeOpenAi(says("Hi"));
    await startConversation(connection, opening({ model, settings: { max_tokens: 100 } })).next([]);
    const { max_tokens, max_completion_tokens } = asked[0]?.body ?? {};
    expect({ max_tokens, max_completion_tokens }).toEqual({
      max_tokens: undefined,
      max_completion_tokens: undefined,
      [name]: 100
    });
  });

  it("a model that only takes tools when it does not think first", async () => {
    const message =
      "Function tools with reasoning_effort are not supported in /v1/chat/completions. Set reasoning_effort to 'none'.";
    const { connection, asked } = fakeOpenAi(refuses(message, "reasoning_effort"), says("Hi"));
    const conversation = startConversation(connection, opening());
    await conversation.next([]);
    expect(conversation.refusals).toEqual([{ setting: "reasoning_effort", message }]);
    expect(asked[1]?.body.reasoning_effort).toBe("none");
  });

  it.each([
    [refuses("The model `new-model` does not exist", null, 404), "does not exist"],
    [refuses("Invalid key", null, 401), "Invalid key"],
    [refuses("Something else is wrong"), "Something else is wrong"],
    [new Response("<html>", { status: 400 }), "no JSON"]
  ])("ends with what the model says", async (answer, expected) => {
    const { connection } = fakeOpenAi(answer);
    await expect(startConversation(connection, opening()).next([])).rejects.toThrow(expected);
  });

  it("the rules of gpt-6-luna, as people have measured them: a temperature is fine once it does not think first", async () => {
    // https://community.n8n.io/t/334469/33, for the older box of the model
    const luna = ({ body }: Asked): Response => {
      if ("max_tokens" in body)
        return refuses("Use 'max_completion_tokens' instead.", "max_tokens");
      const thinks = body.reasoning_effort !== "none";
      if (thinks && "temperature" in body)
        return refuses("Unsupported parameter: 'temperature'", "temperature");
      return thinks
        ? refuses("Function tools need reasoning_effort 'none'.", "reasoning_effort")
        : says("Hi");
    };
    const { connection, asked } = fakeOpenAi(luna);
    const settings = { temperature: 0.2, max_tokens: 100 };
    const conversation = startConversation(connection, opening({ model: "gpt-6-luna", settings }));
    expect((await conversation.next([])).text).toBe("Hi");
    expect(conversation.refusals.map(({ setting }) => setting)).toEqual([
      "max_tokens",
      "reasoning_effort"
    ]);
    expect(asked.at(-1)?.body).toMatchObject({
      max_completion_tokens: 100,
      temperature: 0.2,
      reasoning_effort: "none"
    });
  });

  it("gives up on a model that refuses whatever it gets", async () => {
    const { connection, asked } = fakeOpenAi(
      refuses("Not with reasoning_effort", "reasoning_effort")
    );
    const conversation = startConversation(connection, opening());
    await expect(conversation.next([])).rejects.toThrow("refuses every setting");
    expect(asked.length).toBeLessThan(20);
  });

  it("tries again when there is too much to do, as long as it is told to wait", async () => {
    const busy = new Response("{}", { status: 429, headers: { "retry-after": "3" } });
    const { connection, waited } = fakeOpenAi(
      busy,
      new Response("{}", { status: 503 }),
      new Error("connection lost"),
      says("Hi")
    );
    expect((await startConversation(connection, opening()).next([])).text).toBe("Hi");
    expect(waited).toEqual([3000, 4000, 8000]);
  });

  it("gives up after four times, and never shows the key", async () => {
    const lost = fakeOpenAi(new Error("bad header sk-made-up"));
    await expect(startConversation(lost.connection, opening()).next([])).rejects.toThrow(
      "No answer from models.example: bad header [your key]"
    );
    expect(lost.asked).toHaveLength(4);
    const wrong = fakeOpenAi(refuses("Incorrect API key provided: sk-made-up", null, 401));
    await expect(startConversation(wrong.connection, opening()).next([])).rejects.toThrow(
      new ModelError("Incorrect API key provided: [your key]")
    );
  });

  it("keeps arguments that are no JSON, so that somebody can see them", async () => {
    const { connection } = fakeOpenAi(
      calls(["refund_order", '{"amount": 4'], ["refund_order", "[1]"], ["refund_order", ""])
    );
    expect(
      (await startConversation(connection, opening()).next([])).calls.map(({ args }) => args)
    ).toEqual([{ "(not readable)": '{"amount": 4' }, { input: [1] }, {}]);
  });
});

describe("startConversation, with the newer interface", () => {
  it("sends everything along and stores nothing there", async () => {
    const thought = { type: "reasoning", id: "r1", encrypted_content: "abc" };
    const first = Response.json({
      output: [
        thought,
        { type: "function_call", call_id: "c1", name: "find_order", arguments: '{"order":"A-1"}' }
      ]
    });
    const last = Response.json({
      output: [{ type: "message", content: [{ type: "output_text", text: "Done" }] }]
    });
    const { connection, asked } = fakeOpenAi(first, last);
    const conversation = startConversation(
      connection,
      opening({
        usesResponses: true,
        settings: { max_tokens: 50, reasoning_effort: "low", top_p: 1, json: true }
      })
    );

    expect((await conversation.next([])).calls).toEqual([
      { id: "c1", tool: "find_order", args: { order: "A-1" } }
    ]);
    expect((await conversation.next([{ id: "c1", answer: "[1]" }])).text).toBe("Done");

    expect(asked[0]?.url).toBe("https://models.example/v1/responses");
    expect(asked[0]?.body).toMatchObject({
      store: false,
      instructions: "You help customers.",
      max_output_tokens: 50,
      top_p: 1,
      reasoning: { effort: "low" },
      text: { format: { type: "json_object" } }
    });
    expect((asked[1]?.body.input as unknown[]).slice(1)).toEqual([
      thought,
      expect.objectContaining({ call_id: "c1" }),
      { type: "function_call_output", call_id: "c1", output: "[1]" }
    ]);
  });
});

describe("earlier tool calls in the memory", () => {
  const talk = [
    { role: "assistant" as const, content: "", calls: [{ id: "a", tool: "find", args: { n: 1 } }] },
    { role: "tool" as const, content: "[1]", id: "a" },
    { role: "user" as const, content: "Thanks" }
  ];
  const sent = async (usesResponses: boolean): Promise<Json | undefined> => {
    const answer = { output: [], choices: [{ message: { content: "Hi" } }] };
    const { connection, asked } = fakeOpenAi(Response.json(answer));
    await startConversation(connection, opening({ talk, system: "", usesResponses })).next([]);
    return asked[0]?.body;
  };

  it("go along as chat", async () => {
    expect((await sent(false))?.messages).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "find", arguments: '{"n":1}' } }
        ]
      },
      { role: "tool", tool_call_id: "a", content: "[1]" },
      { role: "user", content: "Thanks" }
    ]);
  });

  it("go along with the newer interface", async () => {
    expect((await sent(true))?.input).toEqual([
      { type: "function_call", call_id: "a", name: "find", arguments: '{"n":1}' },
      { type: "function_call_output", call_id: "a", output: "[1]" },
      { role: "user", content: "Thanks" }
    ]);
  });
});

describe("an answer that is not complete", () => {
  const next = (answer: unknown, usesResponses: boolean) =>
    startConversation(
      fakeOpenAi(Response.json(answer)).connection,
      opening({ usesResponses })
    ).next([]);
  const half = { type: "message", content: [{ type: "output_text", text: "We ship" }] };

  it.each([
    ["length", "the limit of tokens is reached"],
    ["content_filter", "the content filter stops it"],
    ["stop", undefined],
    ["tool_calls", undefined],
    [null, undefined]
  ])("chat ends with %j", async (finish_reason, brokenOff) => {
    const turn = await next(
      { choices: [{ finish_reason, message: { content: "We ship" } }] },
      false
    );
    expect(turn).toMatchObject({ text: "We ship", calls: [] });
    expect(turn.brokenOff).toBe(brokenOff);
  });

  it.each([
    ["max_output_tokens", "the limit of tokens is reached"],
    ["content_filter", "the content filter stops it"],
    ["something new", "the model stops early"]
  ])("the newer interface is incomplete because of %j", async (reason, brokenOff) => {
    const answer = { status: "incomplete", incomplete_details: { reason }, output: [half] };
    expect(await next(answer, true)).toMatchObject({ text: "We ship", brokenOff });
    expect((await next({ status: "completed", output: [half] }, true)).brokenOff).toBeUndefined();
  });

  it("a failed answer and an empty one are errors", async () => {
    const failed = { status: "failed", error: { message: "The server had an error" }, output: [] };
    await expect(next(failed, true)).rejects.toThrow("The server had an error");
    await expect(next({ status: "cancelled", output: [] }, true)).rejects.toThrow("no answer");
    await expect(next({}, true)).rejects.toThrow("no answer");
    await expect(next({ choices: [] }, false)).rejects.toThrow("no answer");
  });
});

describe("startConversation, with Claude", () => {
  const claude = (changes: Partial<Opening> = {}): Opening =>
    opening({ model: "claude-sonnet-5-6", ...changes });

  it("sends what the agent had, in the language of Claude", async () => {
    const { connection, asked } = fakeClaude(claudeSays("Hi"));
    expect(await startConversation(connection, claude({ usesResponses: true })).next([])).toEqual({
      text: "Hi",
      calls: []
    });
    expect(asked[0]?.url).toBe("https://claude.example/v1/messages");
    expect(asked[0]?.headers.get("x-api-key")).toBe("sk-ant-made-up");
    expect(asked[0]?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(asked[0]?.headers.has("authorization")).toBe(false);
    const { tools, ...others } = asked[0]?.body ?? {};
    expect(others).toEqual({
      model: "claude-sonnet-5-6",
      max_tokens: 4096,
      system: "You help customers.",
      messages: [{ role: "user", content: "Refund A-1 please" }]
    });
    expect((tools as unknown[])[0]).toEqual({
      name: "find_order",
      description: "find_order it",
      input_schema: { type: "object", properties: {} }
    });
  });

  it("leaves out what the agent does not have", async () => {
    const { connection, asked } = fakeClaude(claudeSays("Hi"));
    await startConversation(connection, claude({ system: "", tools: [] })).next([]);
    expect(Object.keys(asked[0]?.body ?? {})).toEqual(["model", "max_tokens", "messages"]);
  });

  it("counts the tokens", async () => {
    const { connection } = fakeClaude(
      Response.json({
        content: [{ type: "text", text: "Hi" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 20 }
      })
    );
    const turn = await startConversation(connection, claude()).next([]);
    expect(turn.tokens).toEqual({ in: 100, out: 20 });
  });

  it("gives the answers of two calls at once in one message, and its own thoughts back", async () => {
    const { connection, asked } = fakeClaude(
      claudeCalls(["find_order", { order: "A-1" }], ["find_order", { order: "A-2" }]),
      claudeSays("Found both.")
    );
    const conversation = startConversation(connection, claude());
    expect(await conversation.next([])).toEqual({
      text: "One moment.",
      calls: [
        { id: "toolu_0", tool: "find_order", args: { order: "A-1" } },
        { id: "toolu_1", tool: "find_order", args: { order: "A-2" } }
      ]
    });
    await conversation.next([
      { id: "toolu_0", answer: "[1]" },
      { id: "toolu_1", answer: "[2]" }
    ]);
    const [, called, answered, ...more] = asked[1]?.body.messages as Json[];
    expect(called).toMatchObject({
      role: "assistant",
      content: [thinks, { type: "text" }, { id: "toolu_0" }, { id: "toolu_1" }]
    });
    expect(answered).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_0", content: "[1]" },
        { type: "tool_result", tool_use_id: "toolu_1", content: "[2]" }
      ]
    });
    expect(more).toEqual([]);
  });

  it("knows the earlier calls in the memory of the agent", async () => {
    const { connection, asked } = fakeClaude(claudeSays("Hi"));
    const call = (id: string) => ({ id, tool: "find_order", args: { order: id } });
    const answer = (id: string) => ({ role: "tool", id, content: `[${id}]` }) as const;
    await startConversation(
      connection,
      claude({
        talk: [
          { role: "user", content: "Where are A and B?" },
          { role: "assistant", content: "", calls: [call("A"), call("B")] },
          answer("A"),
          answer("B"),
          { role: "assistant", content: "And C.", calls: [call("C")] },
          answer("C"),
          { role: "assistant", content: "On their way." },
          { role: "user", content: "Thanks" }
        ]
      })
    ).next([]);
    const use = (id: string) => ({
      type: "tool_use",
      id,
      name: "find_order",
      input: { order: id }
    });
    const result = (id: string) => ({
      type: "tool_result",
      tool_use_id: id,
      content: `[${id}]`
    });
    expect(asked[0]?.body.messages).toEqual([
      { role: "user", content: "Where are A and B?" },
      { role: "assistant", content: [use("A"), use("B")] },
      { role: "user", content: [result("A"), result("B")] },
      { role: "assistant", content: [{ type: "text", text: "And C." }, use("C")] },
      { role: "user", content: [result("C")] },
      { role: "assistant", content: "On their way." },
      { role: "user", content: "Thanks" }
    ]);
  });

  it.each([
    ["max_tokens", "the limit of tokens is reached"],
    ["model_context_window_exceeded", "the conversation is too long for the model"],
    ["refusal", "the model refuses to go on"],
    ["something_new", "the model stops early"]
  ])("says that an answer is cut off: %s", async (stopReason, brokenOff) => {
    const { connection } = fakeClaude(claudeSays("Your order is", stopReason));
    expect(await startConversation(connection, claude()).next([])).toMatchObject({ brokenOff });
  });

  it.each([
    ["claude-sonnet-4-6", { temperature: 0.2, top_p: 0.9 }],
    ["claude-haiku-4-5", { temperature: 0.2, top_p: 0.9 }],
    ["claude-opus-4-6", { temperature: 0.2, top_p: 0.9 }],
    ["claude-opus-4-5-20251101", { temperature: 0.2, top_p: 0.9 }],
    ["claude-opus-4-7", {}],
    ["claude-sonnet-5-6", {}]
  ])("sends the settings that the box of n8n sends for %s", async (model, expected) => {
    const { connection, asked } = fakeClaude(claudeSays("Hi"));
    const settings = {
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 100,
      presence_penalty: 1,
      reasoning_effort: "low",
      json: true
    };
    await startConversation(connection, claude({ model, settings, system: "", tools: [] })).next(
      []
    );
    const { messages, ...others } = asked[0]?.body ?? {};
    expect(messages).toHaveLength(1);
    expect(others).toEqual({ model, max_tokens: 100, ...expected });
  });

  it("goes on without a setting that it refuses, and says so", async () => {
    const message = "temperature: range: 0..1";
    const { connection, asked } = fakeClaude(claudeRefuses(message), claudeSays("Hi"));
    const conversation = startConversation(
      connection,
      claude({ model: "claude-sonnet-4-6", settings: { temperature: 1.5 } })
    );
    expect((await conversation.next([])).text).toBe("Hi");
    expect(conversation.refusals).toEqual([{ setting: "temperature", message }]);
    expect(asked[1]?.body).not.toHaveProperty("temperature");
  });

  it.each([
    [claudeRefuses("invalid x-api-key", 401), "invalid x-api-key"],
    [claudeRefuses("max_tokens: 900000 > 128000"), "max_tokens: 900000"],
    [Response.json({ type: "message" }), "no answer"]
  ])("ends with what it says", async (answer, expected) => {
    const { connection } = fakeClaude(answer);
    await expect(startConversation(connection, claude()).next([])).rejects.toThrow(expected);
  });

  it("never shows the key", async () => {
    const { connection } = fakeClaude(claudeRefuses("sk-ant-made-up is not valid", 401));
    await expect(startConversation(connection, claude()).next([])).rejects.toThrow(
      "[your key] is not valid"
    );
  });
});
