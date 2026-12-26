/** What stays on this computer and what Enforra gets. All of it is read from the requests that the stand-in received. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ALLOW, approval, BLOCK } from "./fake-enforra.mjs";
import { after, API_KEY, BASH, before, denied, failed, setUp, silent, START } from "./hook.mjs";

/** Read by the tests of all three plugins. */
const vectors = JSON.parse(
  readFileSync(new URL("../../test-vectors/texts.json", import.meta.url), "utf8")
);

const MARKER = "MARKER";
const facts = (...found) =>
  Object.fromEntries(
    ["credentials", "secrets", "payment_card", "bank_account", "government_id"].map((name) => [
      `contains_${name}`,
      found.includes(name)
    ])
  );
/** A call of a tool of an MCP server. */
const mcp = (args, more) => before("mcp__mail__send", args, more);
const option = (name, value) => ({ [`CLAUDE_PLUGIN_OPTION_${name}`]: value });
const received = (enforra) => JSON.stringify(enforra.requests);

/** What Enforra got: the arguments and the context. */
async function ask(t, event, options) {
  const { enforra, hook } = await setUp(t);
  silent(await hook(event, options));
  const [{ args_summary: sent, context }] = enforra.bodies("decide");
  return { sent, context, enforra };
}

const EVERYWHERE = {
  to: ["jane@example.com"],
  amount: 75,
  subject: `${MARKER} 1`,
  htmlBody: `<p>${MARKER} 2</p>`,
  description: `${MARKER} 3`,
  messages: [
    { role: "user", content: `${MARKER} 4` },
    { content: [{ type: "text", text: `${MARKER} 5` }] }
  ],
  options: {
    footer: { note: `${MARKER} 6`, raw: `${"x".repeat(130)}${MARKER}` },
    comments: [[`${MARKER} 7`]]
  },
  payload: JSON.stringify({
    id: 7,
    note: `${MARKER} 8`,
    more: JSON.stringify([{ reply: `${MARKER} 9` }])
  }),
  email: `Dear Jane,\n${MARKER} 10`,
  anything: `One line\n${MARKER} 11`,
  names: { [`${MARKER} 12 ${"y".repeat(120)}`]: true }
};

describe("the vectors", { concurrency: true }, () => {
  test("each value", async (t) => {
    const {
      sent: { list }
    } = await ask(t, mcp({ list: vectors.values.map(({ name, value }) => ({ [name]: value })) }));
    vectors.values.forEach(({ name, value, becomes }, index) => {
      const instead = list[index][name];
      if (becomes === "sent") return assert.deepEqual(instead, value, name);
      return [value].flat().forEach((text, item) => {
        assert.match(
          [instead].flat()[item],
          new RegExp(`^\\[text: ${[...text].length} characters, fingerprint [0-9a-f]{16}\\]$`, "u"),
          name
        );
      });
    });
  });

  for (const { about, args, sent: expected, hide = [], send = [] } of vectors.calls) {
    test(about, async (t) => {
      const {
        sent: { targetSummary, ...sent }
      } = await ask(t, mcp(args), {
        ...option("API_KEY", vectors.api_key),
        ...option("HIDE", hide.join(",")),
        ...option("SEND", send.join(", "))
      });
      assert.deepEqual(sent, expected);
    });
  }

  test("nothing is said about texts without anything", async (t) => {
    const texts = vectors.texts
      .filter(({ contains }) => !contains)
      .map(({ text }) => [text].flat().join(""));
    const { context } = await ask(
      t,
      mcp({ messages: texts.flatMap((text) => [text, `Hello,\n${text}\nBye`]) })
    );
    assert.deepEqual(context.content, facts());
  });

  for (const { contains, text } of vectors.texts.filter((vector) => vector.contains)) {
    test(`${contains}: ${[text].flat().join("").slice(0, 30)}`, async (t) => {
      const { context } = await ask(
        t,
        mcp({ messages: ["Hello", `Hello,\n${[text].flat().join("")}\nBye`] })
      );
      assert.deepEqual(context.content, facts(contains, contains === "credentials" && "secrets"));
      assert.deepEqual(context.message, context.content);
    });
  }
});

describe("no text leaves", { concurrency: true }, () => {
  for (const [name, rule, isApproved] of [
    ["allowed", ALLOW],
    ["blocked", BLOCK],
    ["approved", approval(["pending", "approved"]), true],
    ["rejected", approval(["rejected"])],
    ["no answer", { http: 503 }]
  ]) {
    test(`of an MCP tool that Enforra does not know yet: ${name}`, async (t) => {
      const { enforra, hook } = await setUp(t, rule);
      await hook(START);
      const { out, err } = await hook(mcp(EVERYWHERE));
      await hook(
        after({
          tool_name: "mcp__mail__send",
          tool_input: EVERYWHERE,
          tool_response: `sent ${MARKER}`
        })
      );
      await hook(mcp(EVERYWHERE, { tool_use_id: "toolu_2" }));
      await hook({
        ...failed(`no mailbox for ${MARKER}`),
        tool_name: "mcp__mail__send",
        tool_use_id: "toolu_2"
      });
      assert.equal(enforra.bodies("register").length, 2);
      assert.deepEqual(
        enforra.bodies("result").map(({ error_message }) => error_message),
        isApproved ? [undefined, "ToolError"] : []
      );
      assert(!(received(enforra) + JSON.stringify(out ?? "") + err).includes(MARKER));
    });
  }

  test("of the tools of Claude Code", async (t) => {
    const { enforra, hook } = await setUp(t);
    const long = `${MARKER} ${"x".repeat(120)}`;
    for (const [tool, input] of [
      ["Agent", { description: long, prompt: MARKER }],
      ["Bash", { command: "ls", description: `Lists\n${MARKER}` }],
      ["CronCreate", { cron: "0 9 * * *", prompt: MARKER }],
      ["Edit", { file_path: "/a", old_string: MARKER, new_string: MARKER }],
      ["NotebookEdit", { notebook_path: "/n", new_source: MARKER }],
      ["REPL", { code: MARKER }],
      ["SendMessage", { to: "main", message: MARKER }],
      ["Skill", { skill: "report", args: long }],
      ["WebFetch", { url: "https://example.com", prompt: MARKER }],
      ["Workflow", { script: MARKER }],
      ["Write", { file_path: "/a", content: MARKER }]
    ])
      silent(await hook(before(tool, input), option("SEND", "content, new_string, code"))); // which opens no private argument
    assert.equal(enforra.bodies("decide").length, 11);
    assert(!received(enforra).includes(MARKER));
  });
});

describe("what is sent", { concurrency: true }, () => {
  test("commands, paths, addresses, and the short labels of Claude", async (t) => {
    const command = "cat <<END > /tmp/a\nHello\nEND";
    for (const [tool, input, summary] of [
      ["Bash", { ...BASH, command }, command],
      ["Monitor", { command, description: "Watch it" }, command],
      ["Agent", { description: "Look around", subagent_type: "Explore" }, "Look around"],
      ["Read", { file_path: `/home/user/${"a".repeat(200)}` }, `/home/user/${"a".repeat(200)}`],
      ["WebSearch", { query: "weather" }, "weather"]
    ])
      assert.deepEqual(
        (await ask(t, before(tool, input))).sent,
        { ...input, targetSummary: summary },
        tool
      );
  });

  test("a long label only when you want it", async (t) => {
    const input = { command: "ls", description: "x".repeat(121) };
    assert.match(
      (await ask(t, before("Bash", input))).sent.description,
      /^\[text: 121 characters, /u
    );
    assert.equal(
      (await ask(t, before("Bash", input), option("SEND", "description"))).sent.description,
      input.description
    );
    assert.match(
      (await ask(t, before("Bash", BASH), option("HIDE", "description"))).sent.description,
      /^\[hidden: 14 characters, /u
    );
  });

  test("the line about a call never holds a text or a hidden value", async (t) => {
    for (const [event, options, summary] of [
      [mcp({ description: "Hi" }), {}, undefined],
      [mcp({ query: "Hi", skill: "x" }), option("HIDE", "query"), "x"],
      [mcp({ pattern: "a\nb", url: "https://example.com" }), {}, "https://example.com"],
      [before("Bash", BASH), option("HIDE", "command"), "Run test suite"],
      [before("Bash", BASH), option("HIDE", "command,description"), undefined],
      [mcp({ description: "Hi" }), option("SEND", "description"), "Hi"]
    ])
      assert.equal((await ask(t, event, options)).sent.targetSummary, summary);
  });

  test("an argument with the name of that line is left alone", async (t) => {
    const { enforra, hook } = await setUp(t, ({ args_summary: sent }) => ({
      ...ALLOW,
      change: { limit: sent.limit > 5 ? 5 : sent.limit }
    }));
    const { out } = await hook(
      mcp({ url: "https://example.com", targetSummary: "mine", limit: 9 })
    );
    assert.equal(enforra.bodies("decide")[0].args_summary.targetSummary, "mine");
    assert.deepEqual(out.hookSpecificOutput.updatedInput, {
      url: "https://example.com",
      targetSummary: "mine",
      limit: 5
    });
  });

  test("facts for the texts that stayed here, and none without a text", async (t) => {
    const write = (content) => before("Write", { file_path: "/a", content });
    assert.deepEqual(
      (await ask(t, write("password: hunter2"))).context.content,
      facts("credentials", "secrets")
    );
    assert.deepEqual((await ask(t, write("password: string"))).context.message, facts());
    const { context } = await ask(t, before());
    assert(!("content" in context) && !("message" in context));
  });

  test("a text of 5 megabytes", async (t) => {
    // also one that is made to be slow
    const { enforra, hook } = await setUp(t);
    for (const piece of [
      "Thank you for your order 12345. ",
      "password: ",
      "4111 1111 1111 1112 ",
      "eyJ",
      '["',
      '"\\"'
    ]) {
      const content = `${piece.repeat(5_000_000 / piece.length).slice(0, -20)} IBAN DE89370400440532013000`;
      const started = performance.now();
      silent(await hook(before("Write", { file_path: "/a", content })));
      assert.equal(enforra.bodies("decide").at(-1).context.content.contains_bank_account, true);
      assert(performance.now() - started < 15_000, piece); // about half a second on an idle computer
    }
  });
});

describe("what Claude Code gets back", { concurrency: true }, () => {
  test("your texts, next to a changed amount", async (t) => {
    const longName = "z".repeat(130);
    const input = {
      ...EVERYWHERE,
      order: { amount: 900, [longName]: "a", lines: ["b", "c"], payload: '{ "note": "Hi" }' }
    };
    for (const wrap of [(rule) => rule, (rule) => approval(["approved"], rule)]) {
      const { hook } = await setUp(t, ({ args_summary: { order } }) =>
        wrap({
          ...ALLOW,
          change: { amount: 50, order: { ...order, amount: 500, lines: order.lines.slice(0, 1) } }
        })
      );
      const { out } = await hook(mcp(input), option("HIDE", "to"));
      assert.deepEqual(out.hookSpecificOutput.updatedInput, {
        ...input,
        amount: 50,
        order: { ...input.order, amount: 500, lines: ["b"] }
      });
    }
  });

  for (const [change, name] of [
    [(sent) => ({ note: sent.body }), "note"], // another text
    [(sent) => ({ body: sent.body.slice(0, 22) }), "body"], // cut off
    [(sent) => ({ body: `${sent.body} Bye` }), "body"],
    [(sent) => ({ list: sent.list.slice(1) }), "list"], // a list without its first text
    [(sent) => ({ payload: sent.payload.replace("7", "8") }), "payload"],
    [(sent) => ({ new: sent.hidden }), "new"]
  ]) {
    test(`never a placeholder: ${name}, ${change}`, async (t) => {
      const input = {
        note: "Hi",
        body: "Hello",
        list: ["a\na", "b\nb"],
        payload: '{"id":7,"text":"x"}',
        hidden: "y"
      };
      for (const rule of [ALLOW, approval(["approved"])]) {
        const { enforra, hook } = await setUp(t, ({ args_summary: sent }) => ({
          ...rule,
          change: change(sent)
        }));
        denied(
          await hook(mcp(input), option("HIDE", "hidden")),
          `a rule changed the arguments, and the text in "${name}" could not be put back.`
        );
        assert.deepEqual(enforra.steps(), ["decide"]);
      }
    });
  }

  test("a name that is a text itself is not in the reason", async (t) => {
    const name = `MARKER ${"y".repeat(130)}`;
    const { hook } = await setUp(t, ({ args_summary: sent }) => ({
      ...ALLOW,
      change: Object.fromEntries(Object.entries(sent).map(([key, value]) => [key, `${value}!`]))
    }));
    denied(
      await hook(mcp({ [name]: "Hello\nJane" })),
      "a rule changed the arguments, and the text in an argument could not be put back."
    );
  });

  test("a text about a placeholder is a text", async (t) => {
    // Claude may write about what it has read in Enforra
    const { hook } = await setUp(t, { ...ALLOW, change: { amount: 5 } });
    const input = {
      title: "[text: 7 characters, fingerprint 0123456789abcdef]",
      body: "[hidden: 7 cards]",
      amount: 9
    };
    assert.deepEqual((await hook(mcp(input))).out.hookSpecificOutput.updatedInput, {
      ...input,
      amount: 5
    });
  });
});

describe("the sent log", { concurrency: true }, () => {
  const lines = async (file) =>
    (await readFile(file, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));

  for (const way of ["CLAUDE_PLUGIN_OPTION_SENT_LOG", "ENFORRA_SENT_LOG"]) {
    test(`shows exactly what was sent: ${way}`, async (t) => {
      const { enforra, hook, data } = await setUp(t, approval(["pending", "approved"]));
      const file = join(data, "sent.jsonl");
      silent(await hook(mcp({ title: "Grüße 😀", body: MARKER }), { [way]: file }));
      silent(await hook(after({ tool_name: "mcp__mail__send" }), { [way]: file }));
      const log = await lines(file);
      assert.deepEqual(
        log.map(({ method, path, body }) => [method, path, body ?? {}]),
        enforra.requests.map(({ method, path, body }) => [method, path, body])
      );
      assert.deepEqual(
        log.map(({ path }) => path.split("/").at(-1)),
        ["register", "decide", "status", "status", "claim", "result"]
      );
      assert(
        log.every(
          (line) =>
            Object.keys(line).join() === "time,method,path,body" &&
            /^20\d\d-\d\d-\d\dT[\d:]{8}Z$/u.test(line.time)
        )
      );
      const everything = await readFile(file, "utf8");
      for (const secret of [MARKER, API_KEY, "uthorization"])
        assert(!everything.includes(secret), secret);
      if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    });
  }

  test("in the home folder", async (t) => {
    const { hook, data } = await setUp(t);
    await hook(before(), { ...option("SENT_LOG", "~/sent.jsonl"), HOME: data, USERPROFILE: data });
    assert.equal((await lines(join(data, "sent.jsonl"))).length, 2);
  });

  test("ten calls at once write whole lines", async (t) => {
    const { hook, data } = await setUp(t);
    const file = join(data, "sent.jsonl");
    await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        hook(
          before("Bash", { command: `echo ${n} ${"x".repeat(20_000)}` }),
          option("SENT_LOG", file)
        )
      )
    );
    assert.equal((await lines(file)).filter(({ path }) => path === "/v1/decide").length, 10);
  });

  test("is told once in each session when it cannot be written, and Claude goes on", async (t) => {
    const { enforra, hook, data } = await setUp(t);
    await mkdir(join(data, "folder"));
    const wrong = option("SENT_LOG", join(data, "folder"));
    silent(await hook(before("Bash", BASH, { agent_id: "a1" }), wrong)); // you would not see it there
    const { code, out } = await hook(before(), wrong);
    assert.deepEqual([code, Object.keys(out)], [0, ["systemMessage"]]);
    assert(
      out.systemMessage.startsWith(
        `What is sent to Enforra cannot be written to ${join(data, "folder")}. `
      )
    );
    silent(await hook(before(), wrong));
    enforra.rule = BLOCK;
    const both = (await hook(before("Bash", BASH, { session_id: "another" }), wrong)).out;
    assert.equal(both.hookSpecificOutput.permissionDecision, "deny");
    assert(both.systemMessage.startsWith("What is sent to Enforra cannot be written"));
    denied(
      await hook(before("Bash", BASH, { session_id: "another" }), wrong),
      "Matched policy: Not this one"
    );
  });
});
