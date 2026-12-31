/** What Enforra is told about a call: the environment, values of all kinds, names, and nothing that has to stay here. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Blocked, Guard, NoDecision, type Args, type GuardOptions } from "../src/index.js";
import { ALLOW, approval } from "./fake-enforra.js";
import { at } from "./setup.js";

/** Runs one call and returns what was sent about it. */
async function ask(options: Partial<GuardOptions>, args: Args = {}, context?: Args) {
  await new Guard({ agentKey: "a", ...options }).run("sync", args, () => "done", { context });
  const sent = at.enforra.bodies("decide").at(-1);
  return { args: sent?.args_summary, context: sent?.context as Args };
}

// The environment ----------------------------------------------------------------------------------------------------

test("the environment can stand in the context", async () => {
  const context = { environment: "production" };
  assert.equal((await ask({ context })).context.environment, "production");
  assert.equal((await ask({}, {}, context)).context.environment, "production");
  assert.equal(
    (await ask({ context: { environment: "staging" } }, {}, context)).context.environment,
    "production"
  );
  assert.equal((await ask({ context: { environment: "" } })).context.environment, "development");
});

test("a setting counts more than the context, and says so once", async () => {
  process.env.ENFORRA_AGENT_ENVIRONMENT = "production";
  for (let round = 0; round < 2; round += 1)
    assert.equal(
      (await ask({ agentKey: "said-once" }, {}, { environment: "development" })).context
        .environment,
      "production"
    );
  assert.deepEqual(at.printed, [
    'The context says environment "development", but this guard is set to "production", and that counts.'
  ]);
});

// Values --------------------------------------------------------------------------------------------------------------

test("a Set, a Map and a BigInt can be read by rules", async () => {
  const args = { recipients: new Set(["x@example.com"]), headers: new Map([["mode", "fast"]]) };
  const sent = await ask({ context: { account: 10n } }, args, { limit: 20n });
  assert.deepEqual(sent.args, { recipients: ["x@example.com"], headers: { mode: "fast" } });
  assert.deepEqual([sent.context.account, sent.context.limit], ["10", "20"]);
});

test("the tool still gets its own Set and Map", async () => {
  const args = { recipients: new Set(["x@example.com"]), headers: new Map([["mode", "fast"]]) };
  let got: unknown;
  await new Guard({ agentKey: "a" }).run("sync", args, (given) => (got = given));
  assert.equal(got, args);
});

test("arguments that change after the check do not run", async () => {
  for (const rule of [ALLOW, approval(["pending", "approved"])]) {
    const order = { lines: [{ amount: 10 }] };
    const ran: unknown[] = [];
    at.enforra.rules.pay = {
      ...rule,
      effectiveArgs: (sent: Args) => {
        order.lines = [{ amount: 9_000 }]; // whoever called changes it while Enforra answers
        return sent;
      }
    };
    await assert.rejects(
      new Guard({ agentKey: "a" }).run("pay", order, (args) => ran.push(args)),
      /the arguments changed after they were checked/u
    );
    assert.deepEqual(ran, []);
  }
});

test("arguments that cannot be read do not reach the tool", async () => {
  for (const effective of ["all of them", [1, 2], 7]) {
    at.enforra.rules.pay = {
      decision: "",
      raw: JSON.stringify({ ...ALLOW, should_execute: true, effective_args: effective })
    };
    const ran: unknown[] = [];
    await assert.rejects(
      new Guard({ agentKey: "a" }).run("pay", { amount: 1 }, (args) => ran.push(args)),
      NoDecision
    );
    assert.deepEqual(ran, []);
  }
});

test("another address gets no arguments, and its answer does not count", async () => {
  const seen: string[] = [];
  const other = createServer((request, response) => {
    seen.push(request.url ?? "");
    response.end(JSON.stringify({ decision: "allow", should_execute: true }));
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/decide`;
  at.enforra.rules.pay = { decision: "", http: 307, location };
  try {
    await assert.rejects(
      new Guard({ agentKey: "a" }).run("pay", {}, () => "paid"),
      NoDecision
    );
    assert.deepEqual(seen, []);
  } finally {
    other.close();
  }
});

// Results -------------------------------------------------------------------------------------------------------------

test("a failure() that throws loses no result and tells nothing about it", async () => {
  at.enforra.rules.pay = approval(["approved"]);
  const result = await new Guard({ agentKey: "a" }).run("pay", {}, () => "Jane Miller", {
    failure: (text) => JSON.parse(text) as string
  });
  assert.equal(result, "Jane Miller");
  assert.equal(at.enforra.bodies("result")[0]?.error_message, "ToolError");
  assert(!JSON.stringify([at.enforra.requests, at.printed]).includes("Jane"));
});

test("the reason of a cancel stays here", async () => {
  at.enforra.rules.pay = approval(["approved"], { claimDelayMs: 50 });
  const cancel = new AbortController();
  const call = new Guard({ agentKey: "a" }).run("pay", {}, () => "paid", { signal: cancel.signal });
  while (at.enforra.bodies("claim").length === 0)
    await new Promise((resolve) => setTimeout(resolve, 1));
  cancel.abort(new Error("Jane Miller closed the chat"));
  await assert.rejects(call, /Jane Miller closed the chat/u);
  while (at.enforra.bodies("result").length === 0)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert(!JSON.stringify(at.enforra.requests).includes("Jane"));
});

test("a yes in the last moment counts", async () => {
  Guard.pollMs = 60_000;
  at.enforra.rules.pay = approval(["pending", "approved"]);
  const guard = new Guard({ agentKey: "a", approvalTimeoutSeconds: 0.2 });
  assert.equal(await guard.run("pay", {}, () => "paid"), "paid");
});

// Names ---------------------------------------------------------------------------------------------------------------

test("names in other alphabets stay different, and are the same as in Python", async () => {
  const names = ["创建客户", "删除客户", "créer", "my tool"];
  for (const name of names) await new Guard({ agentKey: "a" }).run(name, {}, () => "done");
  assert.deepEqual(
    at.enforra.bodies("decide").map((body) => body.tool_name),
    ["____-a726973d", "____-fe0625aa", "cr_er-561435c0", "my_tool"]
  );
});

test("Enforra hears when a server changes its tool", async () => {
  const guard = new Guard({ agentKey: "a" });
  const first = { name: "sync", description: "Read the calendar.", system: "calendar" };
  const second = { ...first, description: "Delete the calendar." };
  for (const tool of [first, first, second, second, first]) guard.register([tool], { watch: true });
  await guard.run("sync", {}, () => "done");
  assert.deepEqual(
    at.enforra
      .bodies("register")
      .flatMap((body) => (body.tools as Args[]).map((tool) => tool.description)),
    ["Read the calendar.", "Delete the calendar."]
  );
});

test("two servers with a tool of the same name are named", async () => {
  const guard = new Guard({ agentKey: "two-servers" });
  for (const system of ["chat", "bank", "bank"]) guard.register([{ name: "send", system }]);
  await guard.run("send", {}, () => "done");
  assert.equal(at.enforra.registered().send?.system, "chat");
  assert.deepEqual(at.printed, [
    "chat and bank both have a tool called send. Enforra knows the first one, and its rules count for both."
  ]);
});

test("the name of a server stays readable, and a key in its address stays here", () => {
  const guard = new Guard({ agentKey: "a" });
  for (const [name, expected] of [
    ["calendar", "calendar"],
    [
      "streamable-http: https://mcp.example.com/mcp",
      "streamable-http: https://mcp.example.com/mcp"
    ],
    [
      "https://mcp.example.com/model-context-protocol/v1",
      "https://mcp.example.com/model-context-protocol/v1"
    ],
    ["https://jo:secret@mcp.example.com/mcp?key=secret#secret", "https://mcp.example.com/mcp"]
  ] as const)
    assert.equal(guard.nameOfServer(name), expected);
  for (const key of ["a1b2c3d4", "SECRETKEYWITHOUTDIGITS", "0b8f1c1e-6f0f-4b57-9d6c-9b1c5a0c7f11"])
    assert.match(
      guard.nameOfServer(`https://mcp.example.com/s/${key}/mcp`),
      /^https:\/\/mcp\.example\.com\/s\/\[fingerprint [0-9a-f]{16}\]\/mcp$/u
    );
});

test("a description never ends with half an emoji", async () => {
  const guard = new Guard({ agentKey: "a" });
  guard.register([{ name: "sync", description: `a${"😀".repeat(2_000)}` }]);
  await guard.run("sync", {}, () => "done");
  assert.equal(at.enforra.registered().sync?.description, `a${"😀".repeat(511)}`);
});

// Settings ------------------------------------------------------------------------------------------------------------

test("hide takes names in every way people write them", async () => {
  const args = { name: "Jane", customer: { iban: "DE1" } };
  for (const hide of [
    "name, iban",
    ["name, iban"],
    ["name", "customer.iban"],
    ["args.name", "iban"]
  ]) {
    const sent = JSON.stringify((await ask({ hide: hide as string[] }, args)).args);
    assert(!sent.includes("Jane") && !sent.includes("DE1"), sent);
  }
});

test("a setting without an effect is named", async () => {
  const wrong = { send: ["customer.note"], hides: ["iban"] } as Partial<GuardOptions>;
  const sent = await ask(wrong, { customer: { note: "Call me" } });
  assert(!JSON.stringify(sent.args).includes("Call me"));
  assert.deepEqual(at.printed, [
    'Enforra has no setting called "hides", so it has no effect.',
    'send: ["customer.note"] has no effect: name the argument itself, such as "note".'
  ]);
});

test("a function with types of its own fits", async () => {
  interface Refund {
    amount: number;
  }
  const issueRefund = async ({ amount }: Refund): Promise<number> => amount;
  const refund: Refund = { amount: 75 };
  const result: number = await new Guard({ agentKey: "a" }).run(
    "issue_refund",
    refund,
    issueRefund
  );
  assert.equal(result, 75);
  assert.equal(new Blocked("no").name, "Blocked");
});
