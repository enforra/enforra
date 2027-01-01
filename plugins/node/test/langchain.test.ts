/** The LangChain adapter with the real langchain, driven by a model that follows a script. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Command, interrupt, MemorySaver } from "@langchain/langgraph";
import {
  createAgent,
  createMiddleware,
  tool,
  ToolMessage,
  type BaseMessage,
  type ToolRuntime
} from "langchain";
import { z } from "zod";
import { enforraMiddleware, type EnforraMiddlewareOptions } from "../src/langchain.js";
import { ALLOW, approval, BLOCK, pause } from "./fake-enforra.js";
import { ScriptedModel, type Step } from "./langchain-model.js";
import { at } from "./setup.js";

type Tools = NonNullable<Parameters<typeof createAgent>[0]["tools"]>;
type Middleware = NonNullable<Parameters<typeof createAgent>[0]["middleware"]>[number];

const refunds: unknown[] = [];
beforeEach(() => {
  refunds.length = 0;
});

const issueRefund = tool(
  ({ amount, paymentId }) => {
    refunds.push([amount, paymentId]);
    return "PRIVATE RESULT";
  },
  {
    name: "issue_refund",
    description: "Refund a payment to a customer.",
    schema: z.object({ amount: z.number(), paymentId: z.string().default("p_1") })
  }
);
const lookUp = tool(({ name }) => `found ${name}`, {
  name: "look_up",
  description: "Read a customer record.",
  schema: z.object({ name: z.string() })
});
const broken = tool(
  ({ reason }): string => {
    throw new RangeError(reason);
  },
  {
    name: "broken",
    description: "Always fails.",
    schema: z.object({ reason: z.string() })
  }
);

const REFUND: Step = [["issue_refund", { amount: 75 }]];
const enforra = (more: EnforraMiddlewareOptions = {}): Middleware =>
  enforraMiddleware({ agentKey: "support-agent", ...more });

/** Lets an agent work through a script. Returns its messages without the question. */
async function work(script: Step[], tools: Tools, middleware: Middleware[], signal?: AbortSignal) {
  const model = new ScriptedModel(script);
  const agent = createAgent({ model, tools, middleware });
  const { messages } = await agent.invoke(
    { messages: [{ role: "user", content: "Please" }] },
    { signal }
  );
  return { model, messages: (messages as BaseMessage[]).slice(1) };
}

const answers = (messages: BaseMessage[]): unknown[] =>
  messages
    .filter((message) => ToolMessage.isInstance(message))
    .map((message) => [message.content, message.status]);

test("an allowed call runs", async () => {
  const { messages } = await work([REFUND, "done"], [issueRefund], [enforra()]);
  assert.deepEqual(refunds, [[75, "p_1"]]);
  assert.equal(messages[1]?.content, "PRIVATE RESULT");
  assert.equal(messages.at(-1)?.content, "done");
  assert.deepEqual(at.enforra.bodies("decide")[0]?.args_summary, { amount: 75 });
  assert(!JSON.stringify(at.enforra.requests).includes("PRIVATE RESULT"));
});

test("a blocked call does not run and the agent goes on", async () => {
  at.enforra.rules.issue_refund = BLOCK;
  const { messages, model } = await work([REFUND, "sorry"], [issueRefund], [enforra()]);
  assert.deepEqual(refunds, []);
  assert.deepEqual(answers(messages), [
    ["Blocked by Enforra: Matched policy: Not this one", "error"]
  ]);
  assert.equal(model.seen[1]?.at(-1)?.content, "Blocked by Enforra: Matched policy: Not this one");
  assert.equal(messages.at(-1)?.content, "sorry");
});

test("changed arguments", async () => {
  at.enforra.rules.issue_refund = { ...ALLOW, effectiveArgs: { amount: 500, paymentId: "p_9" } };
  await work(
    [[["issue_refund", { amount: 900, paymentId: "p_9" }]], "done"],
    [issueRefund],
    [enforra()]
  );
  assert.deepEqual(refunds, [[500, "p_9"]]);
});

test("an approved call runs and is reported", async () => {
  at.enforra.rules.issue_refund = approval(["pending", "approved"]);
  await work([REFUND, "done"], [issueRefund], [enforra()]);
  assert.deepEqual(refunds, [[75, "p_1"]]);
  assert.deepEqual(at.enforra.steps(), ["decide", "status", "status", "claim", "result"]);
  assert.equal(at.enforra.bodies("result")[0]?.status, "executed");
});

for (const [label, rule] of [
  ["rejected", approval(["rejected"])],
  ["expired", approval(["expired"])],
  ["503", { decision: "", http: 503 }]
] as const) {
  test(`no yes, no run: ${label}`, async () => {
    at.enforra.rules.issue_refund = rule;
    const { messages } = await work([REFUND, "sorry"], [issueRefund], [enforra()]);
    assert.deepEqual(refunds, []);
    assert.match(String(messages[1]?.content), /^Blocked by Enforra: /u);
  });
}

test("several calls in one answer", async () => {
  at.enforra.rules.issue_refund = approval(["pending", "pending", "approved"]);
  at.enforra.rules.broken = BLOCK;
  const step: Step = [
    ["issue_refund", { amount: 1 }],
    ["look_up", { name: "Jo" }],
    ["broken", { reason: "x" }]
  ];
  const { messages } = await work([step, "done"], [issueRefund, lookUp, broken], [enforra()]);
  assert.deepEqual(
    answers(messages).map((answer) => (answer as unknown[])[0]),
    ["PRIVATE RESULT", "found Jo", "Blocked by Enforra: Matched policy: Not this one"]
  );
});

for (const [label, rule] of [
  ["allowed", ALLOW],
  ["blocked", BLOCK],
  ["approved", approval(["pending", "approved"])]
] as const) {
  test(`no text leaves: ${label}`, async () => {
    const sent: unknown[] = [];
    const parts = z.object({ parts: z.array(z.object({ text: z.string() })) });
    const sendEmail = tool(
      (email): string => {
        sent.push(email);
        throw new RangeError(`no mailbox for ${email.subject}`);
      },
      {
        name: "send_email",
        description: "Send an email.",
        schema: z.object({
          to: z.string(),
          subject: z.string(),
          message: parts,
          payload: z.string()
        })
      }
    );
    at.enforra.rules.send_email = rule;
    const email = {
      to: "jo@example.com",
      subject: "MARKER 1",
      message: { parts: [{ text: "MARKER 2" }] },
      payload: '{"note":"MARKER 3"}'
    };
    await work([[["send_email", email]], "done"], [sendEmail], [enforra()]);
    assert.deepEqual(sent, rule === BLOCK ? [] : [email]);
    assert(at.enforra.registered().send_email);
    assert.equal(
      (at.enforra.bodies("decide")[0]?.args_summary as { to: string }).to,
      "jo@example.com"
    );
    assert(!(JSON.stringify(at.enforra.requests) + at.printed.join()).includes("MARKER"));
  });
}

test("the tools are registered before the first call", async () => {
  at.enforra.registerDelayMs = 100;
  const plain = tool(() => "x", {
    name: "plain",
    description: "JSON Schema.",
    schema: { type: "object", properties: { a: { type: "string" } } }
  });
  await work([REFUND, "done"], [issueRefund, lookUp, plain], [enforra()]);
  assert.equal(at.enforra.requests[0]?.path, "/v1/agent-capabilities/register");
  assert.equal(at.enforra.bodies("register").length, 1);
  const tools = at.enforra.registered();
  assert.deepEqual(
    [tools.issue_refund?.description, tools.issue_refund?.system],
    ["Refund a payment to a customer.", "langchain"]
  );
  const properties = (name: string): string[] =>
    Object.keys((tools[name]?.input_schema as { properties: object }).properties);
  assert.deepEqual(
    [properties("issue_refund"), properties("plain")],
    [["amount", "paymentId"], ["a"]]
  );
  assert("look_up" in tools);
});

test("a tool the model was not offered is registered before its check", async () => {
  const offerNothing = createMiddleware({
    name: "OfferNothing",
    wrapModelCall: (request, handler) => handler({ ...request, tools: [] })
  });
  await work([REFUND, "done"], [issueRefund], [offerNothing, enforra()]);
  assert.deepEqual(
    at.enforra.requests.map(({ path }) => path),
    ["/v1/agent-capabilities/register", "/v1/decide"]
  );
});

// The same as without the plugin -------------------------------------------------------------------------------------

async function bothWays(
  script: Step[],
  tools: Tools,
  others: Middleware[] = [],
  options: EnforraMiddlewareOptions = {}
) {
  const outcomes: unknown[] = [];
  for (const extra of [[], [enforra(options)]]) {
    try {
      const { messages } = await work(script, tools, [...others, ...extra]);
      // LangChain shows the model where in the code an error came from. That differs, of course.
      outcomes.push(
        messages.map((message) => [
          message.type,
          String(message.content).replace(/\n\s+at .*/gu, "")
        ])
      );
    } catch (error) {
      outcomes.push([(error as Error).name, (error as Error).message]);
    }
  }
  return outcomes;
}

test("an error of the tool", async () => {
  const [without, withPlugin] = await bothWays(
    [[["broken", { reason: "no customer" }]], "sorry"],
    [broken]
  );
  assert.deepEqual(without, withPlugin);
  assert.match(JSON.stringify(without), /RangeError: no customer/u);
});

test("arguments the tool does not take", async () => {
  const [without, withPlugin] = await bothWays(
    [[["issue_refund", { amount: "a lot" }]], "sorry"],
    [issueRefund]
  );
  assert.deepEqual(without, withPlugin);
  assert.match(JSON.stringify(without), /Error invoking tool 'issue_refund'/u);
});

test("a tool that does not exist", async () => {
  const [without, withPlugin] = await bothWays([[["imagined", {}]], "sorry"], [issueRefund]);
  assert.deepEqual(without, withPlugin);
});

test("a middleware that repeats failed calls sees the error, and every repeat is checked", async () => {
  let tries = 0;
  const flaky = tool(
    () => {
      tries += 1;
      if (tries === 1) throw new Error("try again");
      return "ok";
    },
    { name: "flaky", description: "Fails the first time.", schema: z.object({}) }
  );
  const repeat = createMiddleware({
    name: "Repeat",
    wrapToolCall: async (request, handler) => {
      try {
        return await handler(request);
      } catch {
        return handler(request);
      }
    }
  });
  const { messages } = await work(
    [[["flaky", {}]], "done"],
    [flaky],
    [repeat, enforra({ throwToolErrors: true })]
  );
  assert.equal(messages[1]?.content, "ok");
  assert.deepEqual(at.enforra.steps(), ["decide", "decide"]);
});

test("a failed call is reported", async () => {
  at.enforra.rules.broken = approval(["approved"]);
  await work([[["broken", { reason: "jane@example.com" }]], "sorry"], [broken], [enforra()]);
  const [result] = at.enforra.bodies("result");
  assert.deepEqual([result?.status, result?.error_message], ["failed", "RangeError"]);
});

test("an error that a tool returns instead of throwing it is reported", async () => {
  const polite = tool(
    (_, runtime: ToolRuntime) =>
      new ToolMessage({
        content: "No such customer",
        status: "error",
        tool_call_id: runtime.toolCall?.id ?? ""
      }),
    { name: "polite", description: "Read a customer record.", schema: z.object({}) }
  );
  at.enforra.rules.polite = approval(["approved"]);
  const { messages } = await work([[["polite", {}]], "sorry"], [polite], [enforra()]);
  assert.deepEqual(answers(messages), [["No such customer", "error"]]);
  const [result] = at.enforra.bodies("result");
  assert.deepEqual([result?.status, result?.error_message], ["failed", "ToolError"]);
});

test("a tool that pauses the graph", async () => {
  const confirm = tool(({ what }) => `user said ${String(interrupt({ question: what }))}`, {
    name: "confirm",
    description: "Ask the user.",
    schema: z.object({ what: z.string() })
  });
  at.enforra.rules.confirm = approval(["approved"]);
  const model = new ScriptedModel([[["confirm", { what: "sure?" }]], "done"]);
  const agent = createAgent({
    model,
    tools: [confirm],
    middleware: [enforra()],
    checkpointer: new MemorySaver()
  });
  const thread = { configurable: { thread_id: "1" } };
  const paused = await agent.invoke({ messages: [{ role: "user", content: "Please" }] }, thread);
  assert("__interrupt__" in paused);
  const { messages } = (await agent.invoke(new Command({ resume: "yes" }), thread)) as {
    messages: BaseMessage[];
  };
  assert(messages.some((message) => message.content === "user said yes"));
  assert(at.enforra.bodies("result").every((body) => body.status === "executed"));
});

test("a tool that answers with a command", async () => {
  const remember = tool(
    ({ word }, runtime: ToolRuntime) =>
      new Command({
        update: {
          messages: [
            new ToolMessage({ content: `noted ${word}`, tool_call_id: runtime.toolCall?.id ?? "" })
          ]
        }
      }),
    { name: "remember", description: "Change the state.", schema: z.object({ word: z.string() }) }
  );
  const [without, withPlugin] = await bothWays([[["remember", { word: "a" }]], "done"], [remember]);
  assert.deepEqual(without, withPlugin);
  assert.match(JSON.stringify(without), /noted a/u);
});

test("a changed call is checked as the tool gets it", async () => {
  const doubles = createMiddleware({
    name: "Doubles",
    wrapToolCall: (request, handler) =>
      handler({
        ...request,
        toolCall: {
          ...request.toolCall,
          args: { amount: Number(request.toolCall.args.amount) * 2 }
        }
      })
  });
  await work([REFUND, "done"], [issueRefund], [doubles, enforra()]);
  assert.deepEqual(at.enforra.bodies("decide")[0]?.args_summary, { amount: 150 });
  assert.deepEqual(refunds, [[150, "p_1"]]);
});

// Other cases --------------------------------------------------------------------------------------------------------

test("tools of the model provider must be named", async () => {
  const tools = [issueRefund, { type: "web_search_preview" }] as Tools;
  await assert.rejects(
    work([REFUND, "done"], tools, [enforra()]),
    /Enforra cannot check web_search_preview.*unchecked/u
  );
  await work([REFUND, "done"], tools, [enforra({ unchecked: ["web_search_preview"] })]);
  assert.deepEqual(refunds, [[75, "p_1"]]);
});

test("a cancelled run never runs the tool", async () => {
  at.enforra.rules.issue_refund = approval([...Array<string>(30).fill("pending"), "approved"]);
  await assert.rejects(
    work([REFUND, "done"], [issueRefund], [enforra()], AbortSignal.timeout(150))
  );
  await pause(50);
  const asked = at.enforra.steps().length;
  await pause(600);
  assert.deepEqual(refunds, []);
  assert.equal(at.enforra.steps().length, asked); // nobody waits for the approval any more
});

test("the end of a cancelled run is not a message for the model", async () => {
  const run = new AbortController();
  const request = {
    toolCall: { name: "look_up", args: {}, id: "1" },
    runtime: { signal: run.signal }
  };
  const stopped = (): never => {
    run.abort();
    throw new Error("stopped");
  };
  await assert.rejects(async () => enforra().wrapToolCall?.(request as never, stopped), /stopped/u);
});

test("Enforra learns where each value comes from, and nothing of the conversation", async () => {
  await work(
    [
      [["look_up", { name: "Maya" }]],
      [["issue_refund", { amount: 75, paymentId: "Maya" }]],
      "done"
    ],
    [lookUp, issueRefund],
    [enforra()]
  );
  assert.deepEqual(
    at.enforra
      .bodies("decide")
      .map(({ context }) => (context as Record<string, unknown>).request_facts),
    [
      { about: false, from: { name: "nowhere" }, known_sites: [] },
      { about: false, from: { amount: "nowhere", paymentId: "text:look_up" }, known_sites: [] }
    ]
  );
  assert(!/Please|found/.test(JSON.stringify(at.enforra.requests)));
});

test("a model of LangChain takes the second look, and its answer is no part of the run", async () => {
  at.enforra.rules.issue_refund = { ...ALLOW, secondLook: approval(["rejected"]) };
  const looks = new ScriptedModel(["9"]);
  const { messages } = await work(
    [
      [["look_up", { name: "Maya" }]],
      [["issue_refund", { amount: 75, paymentId: "Maya" }]],
      "done"
    ],
    [lookUp, issueRefund],
    [enforra({ secondLook: looks })]
  );
  assert.equal(looks.seen.length, 1, "only the refund, after a tool had answered");
  assert.deepEqual(
    looks.seen[0]?.map((message) => message.getType()),
    ["system", "human"]
  );
  assert.match(looks.seen[0]?.[1]?.text ?? "", /THE ACTION:\nissue_refund\n- amount: 75/u);
  assert(!messages.some(({ text }: { text: string }) => text === "9"));
  assert.deepEqual(
    at.enforra
      .bodies("decide")
      .map(
        ({ context }) =>
          (context as { request_facts: { second_look?: unknown } }).request_facts.second_look
      ),
    [undefined, "ready", 9]
  );
});

test("who streams the agent does not see the answer of the second look", async () => {
  at.enforra.rules.issue_refund = { ...ALLOW, secondLook: approval(["rejected"]) };
  const script: Step[] = [
    [["look_up", { name: "Maya" }]],
    [["issue_refund", { amount: 75, paymentId: "Maya" }]],
    "done"
  ];
  const agent = createAgent({
    model: new ScriptedModel(script),
    tools: [lookUp, issueRefund],
    middleware: [enforra({ secondLook: new ScriptedModel(["9"]) })]
  });
  const seen: string[] = [];
  for await (const [message] of await agent.stream(
    { messages: [{ role: "user", content: "Please" }] },
    { streamMode: "messages" }
  ))
    seen.push((message as BaseMessage).text);
  assert(seen.includes("done"), "the answers of the agent are there");
  assert(!seen.includes("9"), JSON.stringify(seen));
});
