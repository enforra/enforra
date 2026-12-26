/** The core on its own, against the stand-in for the API. */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  Blocked,
  Guard,
  NoDecision,
  type Args,
  type GuardOptions,
  type RunOptions
} from "../src/index.js";
import {
  ALLOW,
  API_KEY,
  approval,
  BLOCK,
  FakeEnforra,
  pause,
  USED_UP_PROTECTED,
  USED_UP_WATCHING,
  type Rule
} from "./fake-enforra.js";
import { at } from "./setup.js";

const RESULT = "PRIVATE RESULT";

/** Runs one tool call and remembers how the tool was called. */
async function refund(
  args: Args,
  options: GuardOptions = {},
  more: RunOptions<string> & { error?: Error } = {}
) {
  const calls: Args[] = [];
  const { error, ...run } = more;
  const tool = (given: Args): string => {
    calls.push(given);
    if (error) throw error;
    return RESULT;
  };
  let result: string | undefined;
  let thrown: unknown;
  try {
    result = await new Guard({ agentKey: "support-agent", ...options }).run(
      "issue_refund",
      args,
      tool,
      run
    );
  } catch (problem) {
    thrown = problem;
  }
  return { calls, result, thrown };
}

const rule = (value: Rule): void => {
  at.enforra.rules.issue_refund = value;
};

// What Enforra decides -----------------------------------------------------------------------------------------------

test("allow runs the tool", async () => {
  const { calls, result } = await refund({ amount: 75 });
  assert.equal(result, RESULT);
  assert.deepEqual(calls, [{ amount: 75 }]);
  assert.deepEqual(at.enforra.steps(), ["decide"]);
});

test("what is sent", async () => {
  const context = { team: "billing", environment: "not this one" };
  await refund({ amount: 75 }, { environment: "staging", context }, { context: { ticket: 7 } });
  assert.deepEqual(at.enforra.bodies("decide"), [
    {
      agent_key: "support-agent",
      tool_name: "issue_refund",
      args_summary: { amount: 75 },
      context: {
        team: "billing",
        ticket: 7,
        environment: "staging",
        enforra_guard: { version: 1, placement: "execution_boundary" }
      }
    }
  ]);
  const headers = at.enforra.requests[0]?.headers;
  assert.equal(headers?.authorization, `Bearer ${API_KEY}`);
  assert.equal(headers?.["x-enforra-constraint-version"], "1");
});

test("log_only runs the tool", async () => {
  rule({ decision: "log_only" });
  assert.equal((await refund({})).result, RESULT);
});

test("block stops the tool and says why", async () => {
  rule(BLOCK);
  const { calls, thrown } = await refund({ amount: 75 });
  assert(thrown instanceof Blocked && !(thrown instanceof NoDecision));
  assert.equal(thrown.message, "Blocked by Enforra: Matched policy: Not this one");
  assert.deepEqual(calls, []);
  assert.deepEqual(at.printed, ["issue_refund: Blocked by Enforra: Matched policy: Not this one"]);
});

test("the reason is always one line", async () => {
  rule({ decision: "block", reason: `Two\nlines   and more ${"x".repeat(900)}` });
  const { thrown } = await refund({});
  assert(thrown instanceof Error && !thrown.message.includes("\n") && thrown.message.length < 540);
});

test("changed arguments reach the tool", async () => {
  rule({ ...ALLOW, effectiveArgs: { amount: 500, currency: "usd" } });
  assert.deepEqual((await refund({ amount: 900, currency: "usd" })).calls, [
    { amount: 500, currency: "usd" }
  ]);
});

test("only the changed part is replaced", async () => {
  // JSON cannot carry every value. What Enforra did not change must reach the tool exactly as it was.
  const when = new Date(0);
  const args = {
    order: { id: 12345678901234567890n, amount: 900 },
    people: [when, "b", "c"],
    when
  };
  rule({
    ...ALLOW,
    effectiveArgs: {
      order: { id: "12345678901234567890", amount: 500 },
      people: ["1970-01-01T00:00:00.000Z", "b"],
      when: "1970-01-01T00:00:00.000Z"
    }
  });
  const { calls } = await refund(args);
  assert.deepEqual(calls, [
    { order: { id: 12345678901234567890n, amount: 500 }, people: [when, "b"], when }
  ]);
  assert.equal(calls[0]?.when, when);
});

for (const answer of [
  { decision: "allow" },
  { decision: "allow", should_execute: false },
  { decision: "allow", should_execute: "true" },
  { decision: "block", should_execute: "false" },
  { decision: "block", should_execute: 1 },
  { decision: "require_approval", should_execute: false, runtime_event_id: "1" },
  {}
]) {
  test(`an unclear answer stops the tool: ${JSON.stringify(answer)}`, async () => {
    rule({ decision: "", raw: JSON.stringify(answer) });
    const { calls, thrown } = await refund({});
    assert(thrown instanceof Blocked);
    assert.deepEqual(calls, []);
  });
}

// A month without actions --------------------------------------------------------------------------------------------

const warningsAboutTheMonth = (): string[] =>
  at.printed.filter((line) => line.includes("actions of this month are used up"));

test("a used-up month is told once where Enforra only watches", async () => {
  rule(USED_UP_WATCHING);
  for (let request = 0; request < 3; request += 1) {
    // a web server often makes a new guard for each request
    const { calls, result } = await refund({ amount: 75 }, { apiKey: "watching" });
    assert.equal(result, RESULT);
    assert.deepEqual(calls, [{ amount: 75 }]);
  }
  assert.deepEqual(at.enforra.steps(), ["decide", "decide", "decide"]);
  assert.deepEqual(at.printed, [
    "The Enforra actions of this month are used up. This project only watches, so your agent " +
      "goes on, but Enforra neither checks nor records its calls until there are new actions."
  ]);
});

test("many calls at once tell it once too", async () => {
  rule(USED_UP_WATCHING);
  const guard = new Guard({ agentKey: "a", apiKey: "many" });
  await Promise.all(Array.from({ length: 20 }, () => guard.run("issue_refund", {}, () => RESULT)));
  assert.equal(at.printed.length, 1);
});

test("it is told again for another key and in another month", async () => {
  rule(USED_UP_WATCHING);
  await refund({}, { apiKey: "first" });
  await refund({}, { apiKey: "second" });
  assert.equal(warningsAboutTheMonth().length, 2);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 32 * 24 * 60 * 60 * 1000 });
  try {
    await refund({}, { apiKey: "first" });
  } finally {
    mock.timers.reset();
  }
  assert.equal(warningsAboutTheMonth().length, 3);
});

test("a month that is nearly used up is not told", async () => {
  rule({
    decision: "",
    raw: JSON.stringify({
      decision: "allow",
      should_execute: true,
      runtime_event_id: "1",
      quota_warning: true
    })
  });
  assert.equal((await refund({}, { apiKey: "nearly" })).result, RESULT);
  assert.deepEqual(at.printed, []);
});

test("a used-up month stops every call under protection", async () => {
  rule(USED_UP_PROTECTED);
  for (let call = 0; call < 2; call += 1) {
    const { calls, thrown } = await refund({}, { apiKey: "protected" });
    assert(thrown instanceof Blocked && !(thrown instanceof NoDecision));
    assert.match(thrown.message, /^Blocked by Enforra: Monthly governed action quota exceeded/u);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual(warningsAboutTheMonth(), []);
});

// Approvals ----------------------------------------------------------------------------------------------------------

test("an approved call runs once, in the right order", async () => {
  rule(approval(["pending", "pending", "approved"], { effectiveArgs: { amount: 500 } }));
  const { calls, result } = await refund({ amount: 900 });
  assert.equal(result, RESULT);
  assert.deepEqual(calls, [{ amount: 500 }]);
  assert.deepEqual(at.enforra.steps(), ["decide", "status", "status", "status", "claim", "result"]);
  const [claim] = at.enforra.bodies("claim");
  assert.deepEqual(at.enforra.bodies("result"), [{ status: "executed", ...claim }]);
});

for (const [value, text] of [
  [approval(["pending", "rejected"]), "a reviewer rejected this action."],
  [approval(["pending", "expired"]), "the request for approval expired before anyone answered."],
  [
    approval(["approved"], { statusDigest: "0".repeat(64) }),
    "the approval belongs to another action."
  ],
  [
    approval(["approved"], { claimStatus: 409 }),
    "the approval was already used or is no longer valid."
  ],
  [
    approval(["approved"], { claimStatus: 500 }),
    "the approval was already used or is no longer valid."
  ]
] as const) {
  test(`no valid approval stops the tool: ${text}`, async () => {
    rule(value);
    const { calls, thrown } = await refund({});
    assert(thrown instanceof Blocked);
    assert.equal(thrown.message, `Blocked by Enforra: ${text}`);
    assert.deepEqual(calls, []);
    assert.deepEqual(at.enforra.bodies("result"), []);
  });
}

test("a wrong digest is never claimed", async () => {
  rule(approval(["approved"], { statusDigest: "0".repeat(64) }));
  await refund({});
  assert(!at.enforra.steps().includes("claim"));
});

for (const claimAnswer of [{}, { claimed: false }, { claimed: "true" }]) {
  test(`an approved call does not run while its claim is not confirmed: ${JSON.stringify(claimAnswer)}`, async () => {
    rule(approval(["approved"], { claimAnswer }));
    const { calls, thrown } = await refund({});
    assert(thrown instanceof Blocked);
    assert.deepEqual(calls, []);
  });
}

test("nobody answers in time", async () => {
  rule(approval(["pending"]));
  const { calls, thrown } = await refund({}, { approvalTimeoutSeconds: 0.1 });
  assert.match(String(thrown), /nobody approved this action within 0.1 seconds\./u);
  assert.deepEqual(calls, []);
  assert(!at.enforra.steps().includes("claim"));
});

test("no waiting at all", async () => {
  rule(approval(["pending"]));
  const started = Date.now();
  assert((await refund({}, { approvalTimeoutSeconds: 0 })).thrown instanceof Blocked);
  assert(Date.now() - started < 1_000);
});

test("a short failure while waiting does not end the wait", async () => {
  rule(approval(["error", "pending", "error", "approved"]));
  assert.equal((await refund({})).result, RESULT);
});

test("a wait is announced at once", async () => {
  rule(approval(["pending", "approved"]));
  await refund({});
  assert.deepEqual(at.printed, [
    "issue_refund needs approval. Waiting up to 10 minutes for an answer in Enforra."
  ]);
});

// No decision --------------------------------------------------------------------------------------------------------

for (const [label, value] of [
  ["500", { decision: "", http: 500 }],
  ["401", { decision: "", http: 401 }],
  ["429", { decision: "", http: 429 }],
  ["HTML", { decision: "", raw: "<html>hello</html>" }],
  ["an empty answer", { decision: "", raw: "" }]
] as const) {
  test(`without a decision nothing runs: ${label}`, async () => {
    rule(value);
    const { calls, thrown } = await refund({});
    assert(thrown instanceof NoDecision);
    assert.equal(
      thrown.message,
      "Blocked by Enforra: no decision, so the call did not run. Enforra could not be " +
        `reached at ${at.enforra.url}, or did not accept the request. Check ENFORRA_API_KEY and ENFORRA_API_BASE.`
    );
    assert.deepEqual(calls, []);
  });
}

test("nobody listens", async () => {
  const { calls, thrown } = await refund({}, { apiBase: "http://127.0.0.1:9" });
  assert(thrown instanceof NoDecision);
  assert.deepEqual(calls, []);
});

test("no answer in time", { timeout: 15_000 }, async () => {
  rule({ ...ALLOW, delayMs: 11_000 }); // the SDK waits for ten seconds
  const { calls, thrown } = await refund({});
  assert(thrown instanceof NoDecision);
  assert.deepEqual(calls, []);
});

test("a redirect does not get the key", async () => {
  const elsewhere = await new FakeEnforra().start();
  const other = elsewhere.url.replace("127.0.0.1", "localhost");
  for (const http of [301, 302, 303, 307, 308]) {
    rule({ decision: "", http, location: `${other}/v1/decide` });
    await refund({});
  }
  assert(elsewhere.requests.every(({ headers }) => headers.authorization === undefined));
  elsewhere.stop();
});

test("arguments that are too large", async () => {
  const { calls, thrown } = await refund({ command: "x".repeat(140_000) });
  assert(thrown instanceof NoDecision && thrown.message.includes("too large to check"));
  assert.deepEqual(calls, []);
  assert.deepEqual(at.enforra.requests, []);
});

test("a long text is not too large, because it is not sent", async () => {
  const content = "x".repeat(140_000);
  assert.deepEqual((await refund({ content })).calls, [{ content }]);
});

// The tool itself ----------------------------------------------------------------------------------------------------

for (const [label, value] of [
  ["allowed", ALLOW],
  ["approved", approval(["approved"])]
] as const) {
  test(`an error of the tool is the same error: ${label}`, async () => {
    rule(value);
    const error = new RangeError("no customer jane@example.com");
    assert.equal((await refund({}, {}, { error })).thrown, error);
    assert(!JSON.stringify(at.enforra.requests).includes("jane@example.com"));
  });
}

test("a failed call is reported without its text", async () => {
  rule(approval(["approved"]));
  await refund({}, {}, { error: new RangeError("no customer jane@example.com") });
  const [result] = at.enforra.bodies("result");
  assert.equal(result?.status, "failed");
  assert.equal(result?.error_message, "RangeError");
});

test("a tool that returns its error", async () => {
  rule(approval(["approved"]));
  assert.equal((await refund({}, {}, { failure: () => "ToolError" })).result, RESULT);
  assert.equal(at.enforra.bodies("result")[0]?.error_message, "ToolError");
});

test("the result of the tool is never sent", async () => {
  rule(approval(["approved"]));
  await refund({});
  rule(ALLOW);
  await refund({});
  assert(!JSON.stringify(at.enforra.requests).includes(RESULT));
});

test("a result that cannot be reported is not lost", async () => {
  rule(approval(["approved"], { resultStatus: 500 }));
  assert.equal((await refund({})).result, RESULT);
  assert.match(at.printed.join(), /could not be verified/u);
});

// Several calls at once, and cancelled ones --------------------------------------------------------------------------

test("two calls at once", async () => {
  at.enforra.rules.one = approval([...Array<string>(10).fill("pending"), "approved"]);
  at.enforra.rules.two = approval([...Array<string>(10).fill("pending"), "rejected"]);
  const guard = new Guard({ agentKey: "a" });
  const ran: Args[] = [];
  const tool = (args: Args): void => {
    ran.push(args);
  };
  const [first, second, third] = await Promise.allSettled([
    guard.run("one", { n: 1 }, tool),
    guard.run("two", { n: 2 }, tool),
    guard.run("three", { n: 3 }, tool)
  ]);
  assert.deepEqual(
    [first?.status, second?.status, third?.status],
    ["fulfilled", "rejected", "fulfilled"]
  );
  assert.deepEqual(ran, [{ n: 3 }, { n: 1 }]);
});

test("a cancelled wait never runs the tool", async () => {
  rule(approval([...Array<string>(20).fill("pending"), "approved"]));
  const { calls, thrown } = await refund({}, {}, { signal: AbortSignal.timeout(80) });
  assert.equal((thrown as Error).name, "TimeoutError");
  const asked = at.enforra.steps().length;
  assert(asked < 20); // it stopped at once
  await pause(500);
  assert.deepEqual(calls, []);
  assert.equal(at.enforra.steps().length, asked); // and nobody asks any more
});

test("a run that is cancelled during the check never runs the tool", async () => {
  rule({ ...ALLOW, delayMs: 200 });
  const { calls, thrown } = await refund({}, {}, { signal: AbortSignal.timeout(50) });
  assert.equal((thrown as Error).name, "TimeoutError");
  assert.deepEqual(calls, []);
});

// The tools of the agent ---------------------------------------------------------------------------------------------

const REFUND = {
  name: "issue refund!",
  description: "x".repeat(2_000),
  inputSchema: { type: "object" },
  system: "shop"
};

test("tools are registered once and before the first decision", async () => {
  at.enforra.registerDelayMs = 200;
  const guard = new Guard({ agentKey: "support-agent", environment: "staging" });
  guard.register([REFUND]);
  guard.register([REFUND]);
  await guard.run("issue refund!", {}, () => RESULT);
  guard.register([REFUND]);
  assert.deepEqual(
    at.enforra.requests.map(({ path }) => path),
    ["/v1/agent-capabilities/register", "/v1/decide"]
  );
  const [body] = at.enforra.bodies("register");
  assert.deepEqual(body?.agent, {
    key: "support-agent",
    name: "support-agent",
    purpose: null,
    environment: "staging"
  });
  assert.equal(body?.replace_existing, false); // another process may have more tools of this agent
  const tool = at.enforra.registered().issue_refund_;
  assert.equal((tool?.description as string).length, 1_024);
  assert.deepEqual(
    [tool?.display_name, tool?.system, tool?.environment],
    ["issue refund!", "shop", "staging"]
  );
  assert.equal(at.enforra.bodies("decide")[0]?.tool_name, "issue_refund_");
});

test("a failed registration stops nothing and is tried again", async () => {
  const asked = (): string[] => at.enforra.requests.map(({ path }) => path.split("/").at(-1) ?? "");
  at.enforra.registerStatus = 503;
  const guard = new Guard({ agentKey: "a" });
  guard.register([REFUND]);
  assert.equal(await guard.run("issue refund!", {}, () => RESULT), RESULT);
  assert.match(
    at.printed.join(),
    /tools of a\. Until that works, rules about a kind of action may miss them\..*No room for more agents/u
  );
  assert.deepEqual(asked(), ["register", "register", "decide"]);

  at.enforra.registerStatus = 200;
  await guard.run("issue refund!", {}, () => RESULT); // too early for a third time
  assert.deepEqual(asked(), ["register", "register", "decide", "decide"]);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  try {
    for (let call = 0; call < 2; call += 1) await guard.run("issue refund!", {}, () => RESULT);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(asked(), [
    "register",
    "register",
    "decide",
    "decide",
    "register",
    "decide",
    "decide"
  ]);
  assert.deepEqual(Object.keys(at.enforra.registered()), ["issue_refund_"]);
});

test("a registration that hangs holds up the first call for 5 seconds at most", async () => {
  at.enforra.registerDelayMs = 60_000;
  const guard = new Guard({ agentKey: "a" });
  guard.register([REFUND]);
  const started = Date.now();
  assert.equal(await guard.run("issue refund!", {}, () => RESULT), RESULT);
  assert(Date.now() - started < 7_000);
});

test("many tools are sent in parts", async () => {
  const inputSchema = { type: "object", description: "y".repeat(30_000) };
  const guard = new Guard({ agentKey: "a" });
  guard.register(Array.from({ length: 10 }, (_, n) => ({ name: `tool_${n}`, inputSchema })));
  guard.register([{ name: "huge", inputSchema: { description: "y".repeat(200_000) } }]);
  await guard.run("tool_1", {}, () => RESULT);
  assert.equal(Object.keys(at.enforra.registered()).length, 11);
  assert.equal(at.enforra.registered().huge?.input_schema, null);
  assert(at.enforra.bodies("register").every((body) => JSON.stringify(body).length < 128 * 1024));
});

test("long tool names stay different", async () => {
  const guard = new Guard({ agentKey: "a" });
  await guard.run(`${"n".repeat(200)}1`, {}, () => RESULT);
  await guard.run(`${"n".repeat(200)}2`, {}, () => RESULT);
  const names = at.enforra.bodies("decide").map((body) => body.tool_name as string);
  assert.equal(new Set(names).size, 2);
  assert(names.every((name) => name.length <= 128));
});

// Settings and secrets -----------------------------------------------------------------------------------------------

test("hidden arguments stay here", async () => {
  rule(approval(["approved"]));
  const { calls } = await refund({ path: "a.txt", content: "very private" }, { hide: ["content"] });
  assert.deepEqual(calls, [{ path: "a.txt", content: "very private" }]);
  const sent = at.enforra.bodies("decide")[0]?.args_summary as Args;
  assert.match(sent.content as string, /^\[hidden: 12 characters, fingerprint [0-9a-f]{16}\]$/u);
  assert(!JSON.stringify(at.enforra.requests).includes("very private"));
});

test("without the key nobody can guess a hidden value from its fingerprint", async () => {
  for (const apiKey of [API_KEY, API_KEY, "another-key"])
    await refund({ content: "yes" }, { hide: ["content"], apiKey });
  const [first, same, other] = at.enforra
    .bodies("decide")
    .map((body) => (body.args_summary as Args).content);
  assert.equal(first, same);
  assert.notEqual(first, other);
});

test("settings come from the environment", () => {
  Object.assign(process.env, {
    ENFORRA_AGENT_KEY: "from-env",
    ENFORRA_AGENT_ENVIRONMENT: "production",
    ENFORRA_APPROVAL_WAIT_SECONDS: "90"
  });
  const guard = new Guard();
  assert.deepEqual(
    [guard.agentKey, guard.environment, guard.approvalTimeoutSeconds],
    ["from-env", "production", 90]
  );
  assert.equal(new Guard({ agentKey: "given" }).agentKey, "given");
  delete process.env.ENFORRA_API_BASE;
  assert.equal(new Guard().apiBase, "https://api.enforra.com");
});

for (const [name, value, text] of [
  ["ENFORRA_API_KEY", "", "ENFORRA_API_KEY is missing"],
  ["ENFORRA_API_KEY", "enf cloud SECRET", "not an API key"],
  ["ENFORRA_AGENT_KEY", "", 'agentKey: "support-agent"'],
  ["ENFORRA_AGENT_KEY", "support agent", 'agentKey: "support-agent"'],
  ["ENFORRA_API_BASE", "api.enforra.com", "https://api.enforra.com"],
  ["ENFORRA_APPROVAL_WAIT_SECONDS", "soon", "number of seconds"]
] as const) {
  test(`a wrong setting is named at the start: ${name}=${value}`, () => {
    process.env.ENFORRA_AGENT_KEY = "a";
    process.env[name] = value;
    assert.throws(
      () => new Guard(),
      (error: Error) => error.message.includes(text) && !error.message.includes("SECRET")
    );
  });
}

test("the key never shows", async () => {
  const { inspect } = await import("node:util");
  const guard = new Guard({ agentKey: "a", apiKey: `${API_KEY}\n` });
  const seen = [inspect(guard, { depth: 9, showHidden: true }), JSON.stringify(guard)];
  for (const value of [
    { decision: "", http: 401 },
    { decision: "", raw: "no" },
    BLOCK,
    approval(["approved"], { claimStatus: 409 })
  ]) {
    rule(value);
    await assert.rejects(
      guard.run("issue_refund", {}, () => RESULT),
      (error: Error) => {
        seen.push(inspect(error, { depth: 9 }));
        return true;
      }
    );
  }
  assert(!seen.concat(at.printed).join().includes(API_KEY));
});
