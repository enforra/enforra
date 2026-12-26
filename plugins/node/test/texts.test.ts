/** What stays on this computer and what Enforra gets. All of it is read from the requests that the stand-in received. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { factsAbout } from "../src/facts.js";
import { Blocked, Guard, type Args, type GuardOptions, type RunOptions } from "../src/index.js";
import { ALLOW, API_KEY, approval, BLOCK, type Rule } from "./fake-enforra.js";
import { at } from "./setup.js";

/** Read by the tests of all three plugins. */
const vectors = JSON.parse(
  readFileSync(new URL("../../test-vectors/texts.json", import.meta.url), "utf8")
) as {
  api_key: string;
  values: { name: string; value: unknown; becomes: "sent" | "text" }[];
  calls: { about: string; hide?: string[]; send?: string[]; args: Args; sent: Args }[];
  texts: { contains: string | null; text: string | string[] }[];
};

const MARKER = "MARKER";
const facts = (...found: string[]): Args =>
  Object.fromEntries(
    ["credentials", "secrets", "payment_card", "bank_account", "government_id"].map((name) => [
      `contains_${name}`,
      found.includes(name)
    ])
  );

type Tool = (given: Args) => unknown;
/** Runs one call. Unless the test has a tool of its own, it returns what the tool got. */
const run = (
  args: Args,
  options: GuardOptions = {},
  tool: Tool = (given) => given,
  more: RunOptions<unknown> = {}
): Promise<unknown> => new Guard({ agentKey: "a", ...options }).run("send_email", args, tool, more);

/** What Enforra got: the arguments and the context. */
async function ask(args: Args, options: GuardOptions = {}): Promise<{ sent: Args; context: Args }> {
  await run(args, options);
  const body = at.enforra.bodies("decide").at(-1);
  return { sent: body?.args_summary as Args, context: body?.context as Args };
}

const rule = (value: Rule): void => {
  at.enforra.rules.send_email = value;
};
const received = (): string => JSON.stringify(at.enforra.requests);

// The vectors --------------------------------------------------------------------------------------------------------

test("each value", async () => {
  for (const { name, value, becomes } of vectors.values) {
    const { sent } = await ask({ [name]: value });
    if (becomes === "sent") {
      assert.deepEqual(sent[name], value, name);
      continue;
    }
    const texts = [value].flat() as string[];
    const instead = [sent[name]].flat() as string[];
    texts.forEach((text, index) => {
      assert.match(
        String(instead[index]),
        new RegExp(`^\\[text: ${[...text].length} characters, fingerprint [0-9a-f]{16}\\]$`, "u"),
        name
      );
    });
  }
});

for (const { about, args, sent, ...settings } of vectors.calls) {
  test(`a call: ${about}`, async () => {
    assert.deepEqual((await ask(args, { apiKey: vectors.api_key, ...settings })).sent, sent);
  });
}

test("what is said about each text", () => {
  for (const { contains, text: parts } of vectors.texts) {
    const text = [parts].flat().join("");
    const found =
      contains === "credentials" ? ["credentials", "secrets"] : contains ? [contains] : [];
    for (const one of [text, `Hello,\n${text}\nBye`])
      assert.deepEqual(factsAbout(["Hello", one]), facts(...found), one);
  }
});

// No text leaves -----------------------------------------------------------------------------------------------------

const EVERYWHERE: Args = {
  to: ["jane@example.com"],
  amount: 75,
  subject: `${MARKER} 1`,
  htmlBody: `<p>${MARKER} 2</p>`,
  messages: [
    { role: "user", content: `${MARKER} 3` },
    { content: [{ type: "text", text: `${MARKER} 4` }] }
  ],
  options: {
    footer: { note: `${MARKER} 5`, raw: `${"x".repeat(130)}${MARKER}` },
    comments: [[`${MARKER} 6`]]
  },
  description: { en: `${MARKER} 7` },
  payload: JSON.stringify({
    id: 7,
    note: `${MARKER} 8`,
    more: JSON.stringify([{ reply: `${MARKER} 9` }])
  }),
  email: `Dear Jane,\n${MARKER} 10`,
  anything: `One line\n${MARKER} 11`,
  names: { [`${MARKER} 12 ${"y".repeat(120)}`]: true },
  file: Buffer.from(`One line\n${MARKER} 13`),
  content: new Uint8Array([0xff, 0xfe, ...Buffer.from(`${MARKER} 14`)])
};

for (const [label, value, runsIt] of [
  ["allowed", ALLOW, true],
  ["approved", approval(["pending", "approved"]), true],
  ["blocked", BLOCK, false],
  ["rejected", approval(["rejected"]), false],
  ["no answer", { decision: "", http: 503 }, false]
] as const) {
  test(`no text leaves, also when Enforra hears of the tool for the first time, and when the tool fails: ${label}`, async () => {
    rule(value);
    const guard = new Guard({ agentKey: "a", context: { team: "support" } });
    guard.register([
      { name: "send_email", description: "Send an email.", inputSchema: { type: "object" } }
    ]);
    const broken = ({ subject }: Args): never => {
      throw Object.assign(new RangeError(`could not send ${String(subject)}`), {
        name: `no mailbox for ${String(subject)}`
      });
    };
    const ended: string[] = [];
    for (const [tool, more] of [
      [(args: Args) => args, {}],
      [(args: Args) => args, { failure: () => `could not send ${MARKER}` }],
      [broken, {}]
    ] as [Tool, RunOptions<unknown>][]) {
      await guard.run("send_email", EVERYWHERE, tool, more).then(
        (result) => {
          ended.push("returned");
          assert.deepEqual(result, EVERYWHERE);
        },
        (error: unknown) => {
          ended.push(error instanceof Blocked ? "blocked" : "failed");
        }
      );
    }
    assert.deepEqual(
      ended,
      runsIt ? ["returned", "returned", "failed"] : ["blocked", "blocked", "blocked"]
    );
    assert.equal(at.enforra.bodies("decide").length, 3);
    assert(at.enforra.registered().send_email);
    const everything = received() + at.printed.join();
    assert(!everything.includes(MARKER));
    assert(!everything.includes(String([...Buffer.from(MARKER)]))); // nor as the numbers of its letters
  });
}

test("an error is told by its name only", async () => {
  rule(approval(["approved"]));
  for (const [problem, told] of [
    ["NotFound", "NotFound"],
    ["http_404", "http_404"],
    ["no customer Jane", "ToolError"],
    ["x".repeat(65), "ToolError"]
  ] as const) {
    await run({}, {}, undefined, { failure: () => problem });
    assert.equal(at.enforra.bodies("result").at(-1)?.error_message, told);
  }
});

// The tool gets everything -------------------------------------------------------------------------------------------

for (const [label, value] of [
  ["allowed", ALLOW],
  ["approved", approval(["pending", "approved"])]
] as const) {
  test(`the tool gets the texts: ${label}`, async () => {
    rule(value);
    assert.equal(await run(EVERYWHERE, { hide: ["to"] }), EVERYWHERE);
  });

  test(`a limit next to a text: ${label}`, async () => {
    const longName = "z".repeat(130);
    const file = Buffer.from("\n");
    const args = {
      amount: 900,
      note: "Hi",
      order: { amount: 900, [longName]: "a", lines: ["b", "c"], file, id: undefined }
    };
    rule({
      ...value,
      effectiveArgs: (sent) => ({
        ...sent,
        amount: 500,
        order: { ...sent.order, amount: 500, lines: sent.order.lines.slice(0, 1) }
      })
    });
    assert.deepEqual(await run(args), {
      amount: 500,
      note: "Hi",
      order: { amount: 500, [longName]: "a", lines: ["b"], file }
    });
  });

  for (const [change, name] of [
    [(sent: Args) => ({ ...sent, note: sent.body }), "note"], // another text
    [(sent: Args) => ({ ...sent, body: String(sent.body).slice(0, 22) }), "body"], // cut off
    [(sent: Args) => ({ ...sent, body: `${String(sent.body)} Bye` }), "body"],
    [(sent: Args) => ({ ...sent, list: (sent.list as string[]).slice(1) }), "list"], // a list without its first text
    [(sent: Args) => ({ ...sent, payload: String(sent.payload).replace("7", "8") }), "payload"],
    [(sent: Args) => ({ ...sent, new: sent.hidden }), "new"]
  ] as const) {
    test(`a tool never gets a placeholder: ${label}, ${name}, ${String(change)}`, async () => {
      const args = {
        note: "Hi",
        body: "Hello",
        list: ["a\na", "b\nb"],
        payload: '{"id":7,"text":"x"}',
        hidden: "y"
      };
      rule({ ...value, effectiveArgs: change });
      const ran: Args[] = [];
      await assert.rejects(
        run(args, { hide: ["hidden"] }, (given) => {
          ran.push(given);
        }),
        (error) =>
          error instanceof Blocked &&
          error.message ===
            `Blocked by Enforra: a rule changed the arguments, and the text in "${name}" could not be put back.`
      );
      assert.deepEqual(ran, []);
      assert(at.enforra.bodies("result").every(({ status }) => status === "failed"));
    });
  }
}

test("a text about a placeholder is a text", async () => {
  // an agent may write about what it has read in Enforra
  const args = {
    title: "[text: 7 characters, fingerprint 0123456789abcdef]",
    body: "[hidden: 7 cards]",
    amount: 9
  };
  rule({ ...ALLOW, effectiveArgs: (sent) => ({ ...sent, amount: 5 }) });
  assert.deepEqual(await run(args), { ...args, amount: 5 });
});

test("a long number in a string is not rounded", async () => {
  const payload =
    '{"id":12345678901234567890,"rate":0.1234567890123456789,"text":"see [1234567890123456789]","note":"x"}';
  const { sent } = await ask({ payload, title: '{"id":-12345678901234567890}' });
  assert.match(
    String(sent.payload),
    /^\{"id":"12345678901234567890","rate":0\.12345678901234568,"text":"\[text: 25 .*"note":"\[text: 1 /u
  );
  assert.equal(sent.title, '{"id":"-12345678901234567890"}');
});

// What Enforra learns about the texts --------------------------------------------------------------------------------

test("facts go where the rules look", async () => {
  const { context } = await ask({ body: "password: hunter2" });
  assert.deepEqual(context.content, facts("credentials", "secrets"));
  assert.deepEqual(context.message, context.content);
  assert(!received().includes("hunter2"));
});

test("facts are about everything that stayed here", async () => {
  assert.deepEqual(
    (await ask({ subject: "Hi", body: "4111 1111 1111 1111" })).context.content,
    facts("payment_card")
  );
  assert.deepEqual(
    (await ask({ card: 4111111111111111 }, { hide: ["card"] })).context.content,
    facts("payment_card")
  );
  assert.deepEqual(
    (await ask({ to: "x", payload: '{"note":"123-45-6789"}' })).context.content,
    facts("government_id")
  );
});

test("without a text there are no facts", async () => {
  for (const [args, options] of [
    [{ amount: 7, body: "" }, {}],
    [{ body: "password: hunter2" }, { send: ["body"] }]
  ] as const) {
    const { context } = await ask(args, options);
    assert(!("content" in context) && !("message" in context));
  }
});

test("what the developer says is kept", async () => {
  const content = {
    contains_pii: true,
    contains_payment_card: true,
    contains_credentials: false,
    language: "en"
  };
  const given = { content, message: { recipient_scope: "external" }, team: "billing" };
  const { context } = await ask({ body: "password: hunter2" }, { context: given });
  const found = facts("credentials", "secrets");
  assert.deepEqual(context.content, {
    ...found,
    contains_pii: true,
    contains_payment_card: true,
    language: "en"
  });
  assert.deepEqual(
    [context.message, context.team],
    [{ ...found, recipient_scope: "external" }, "billing"]
  );
  for (const other of ["my own", ["a"], 7, null]) {
    const { context: left } = await ask(
      { body: "password: hunter2" },
      { context: { content: other } }
    );
    assert.deepEqual(left.content, other);
    assert.equal((left.message as Args).contains_credentials, true);
  }
});

test("a text of 5 megabytes", { timeout: 120_000 }, async () => {
  // also one that is made to be slow
  for (const piece of [
    "Thank you for your order 12345. ",
    "password: ",
    "4111 1111 1111 1112 ",
    "eyJ",
    "://a:",
    '{"a":"',
    '\\"',
    '["',
    '"\\"'
  ]) {
    const body = `${piece.repeat(5_000_000 / piece.length).slice(0, -20)} IBAN DE89370400440532013000`;
    const started = performance.now();
    const { sent, context } = await ask({ body, title: body });
    assert(String(sent.body).startsWith(`[text: ${body.length} characters`));
    assert.equal((context.content as Args).contains_bank_account, true);
    assert(performance.now() - started < 15_000, piece); // well below one second on an idle computer
  }
});

// The sent log -------------------------------------------------------------------------------------------------------

const lines = (file: string): Args[] =>
  readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Args);

/** A folder for one test. */
function folder(t: { after: (clean: () => void) => void }): string {
  const path = mkdtempSync(join(tmpdir(), "enforra-guard-"));
  t.after(() => {
    rmSync(path, { recursive: true });
  });
  return path;
}

for (const way of ["option", "environment"] as const) {
  test(`the sent log shows exactly what was sent: ${way}`, async (t) => {
    const file = join(folder(t), "sent.jsonl");
    if (way === "environment") process.env.ENFORRA_SENT_LOG = file;
    rule(approval(["pending", "approved"]));
    const guard = new Guard({ agentKey: "a", ...(way === "option" ? { sentLog: file } : {}) });
    guard.register([{ name: "send_email" }]);
    await guard.run("send_email", { title: "Grüße 😀", body: MARKER }, () => 1);
    const log = lines(file);
    assert.deepEqual(
      log.map(({ method, path, body }) => [method, path, body ?? {}]),
      at.enforra.requests.map(({ method, path, body }) => [method, path, body])
    );
    assert.deepEqual(
      log.map(({ path }) => String(path).split("/").at(-1)),
      ["register", "decide", "status", "status", "claim", "result"]
    );
    assert(
      log.every(
        (line) =>
          Object.keys(line).join() === "time,method,path,body" &&
          /^20\d\d-\d\d-\d\dT[\d:]{8}Z$/u.test(String(line.time))
      )
    );
    const everything = readFileSync(file, "utf8");
    for (const secret of [MARKER, API_KEY, "uthorization"])
      assert(!everything.includes(secret), secret);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    await guard.run("send_email", {}, () => 1);
    assert.equal(lines(file).length, at.enforra.requests.length); // it goes on in the same file
  });
}

test("a sent log in the home folder", async (t) => {
  const { HOME, USERPROFILE } = process.env;
  Object.assign(process.env, { HOME: folder(t), USERPROFILE: folder(t) });
  try {
    const { homedir } = await import("node:os");
    await run({}, { sentLog: "~/sent.jsonl" });
    assert.equal(lines(join(homedir(), "sent.jsonl")).length, 1);
  } finally {
    Object.assign(process.env, { HOME, USERPROFILE });
    if (USERPROFILE === undefined) delete process.env.USERPROFILE;
  }
});

test("a sent log that cannot be written is told once", async (t) => {
  const file = join(folder(t), "no folder", "sent.jsonl");
  for (let call = 0; call < 3; call += 1)
    assert.deepEqual(await run({ amount: 7 }, { sentLog: file }), { amount: 7 });
  assert.equal(at.printed.length, 1);
  assert(at.printed[0]?.startsWith(`What is sent to Enforra cannot be written to ${file}. `));
});
