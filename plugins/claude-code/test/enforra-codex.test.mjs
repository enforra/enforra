/** The hook on its own: started as Codex starts it, with what Codex 0.180 hands over. */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { callIn, NOT_CHECKED, READS, TOOLS } from "../plugin/hooks/codex.mjs";
import { ALLOW, approval, BLOCK, USED_UP_PROTECTED, USED_UP_WATCHING } from "./fake-enforra.mjs";
import { API_KEY, setUp, silent } from "./hook.mjs";

const COMMON = {
  session_id: "01a2c54d-27d6-7be3-a50a-051f1a829aac",
  turn_id: "01a2c54d-27e7-7ea2-84c0-2dc818e997a4",
  transcript_path: "/home/user/.codex/sessions/rollout.jsonl",
  cwd: "/home/user/my-project",
  model: "gpt-5.5",
  permission_mode: "default"
};
const START = { ...COMMON, hook_event_name: "SessionStart", source: "startup" };
const before = (tool_name, tool_input = {}, more = {}) => ({
  ...COMMON,
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input,
  tool_use_id: "call_1",
  ...more
});
const after = (more = {}) => ({
  ...COMMON,
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
  tool_response: "PRIVATE RESULT",
  tool_use_id: "call_1",
  ...more
});
const bash = (command = "npm test", more) => before("Bash", { command }, more);
const inPatch = (...lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const patch = (...lines) => before("apply_patch", { command: inPatch(...lines) });

/** Exit code 2 and the reason on stderr. */
const refused = (result, reason) =>
  assert.deepEqual(result, { code: 2, err: `Blocked by Enforra: ${reason}`, out: undefined });

describe("what Enforra decides", { concurrency: true }, () => {
  for (const decision of ["allow", "log_only"]) {
    test(`${decision} stays silent, so the rules of Codex decide`, async (t) => {
      const { enforra, codex } = await setUp(t, { decision });
      silent(await codex(bash()));
      assert.deepEqual(enforra.steps(), ["decide"]);
    });
  }

  test("block stops the call and says why", async (t) => {
    const { enforra, codex } = await setUp(t, BLOCK);
    refused(await codex(bash()), "Matched policy: Not this one");
    refused(await codex(patch("*** Delete File: a")), "Matched policy: Not this one");
    assert.deepEqual(enforra.steps(), ["decide", "decide"]);
  });

  test("a limit stops the call and says what it is, before a person is asked", async (t) => {
    const limits = {
      change: { amount: 100, to: ["a@example.com"] },
      constraints: [
        { type: "max_number", field: "args.amount", max: 100 },
        { type: "max_items", field: "to", maxItems: 1 },
        { type: "max_number", field: "args.count", max: 5 } // kept
      ],
      constraint_changes: [
        { field: "args.amount", type: "max_number", action: "clamped" },
        { field: "to", type: "max_items", action: "truncated" }
      ]
    };
    for (const rule of [{ ...ALLOW, ...limits }, approval(["approved"], limits)]) {
      const { enforra, codex } = await setUp(t, rule);
      refused(
        await codex(
          before("mcp__shop__refund", {
            amount: 900,
            to: ["a@example.com", "b@example.com"],
            count: 1
          })
        ),
        "a rule sets a limit: amount at most 100, to at most 1 items. Make the call again within it."
      );
      assert.deepEqual(enforra.steps(), ["decide"]);
    }
  });

  for (const answer of [
    { decision: "allow" },
    { decision: "require_approval", should_execute: false, runtime_event_id: "1" },
    {}
  ]) {
    test(`an unclear answer stops the call: ${JSON.stringify(answer)}`, async (t) => {
      const { codex } = await setUp(t, { raw: JSON.stringify(answer) });
      refused(await codex(bash()), "a rule does not allow this action.");
    });
  }

  test("a used-up month is told once where Enforra only watches, and stops every call under protection", async (t) => {
    const { enforra, codex } = await setUp(t, USED_UP_WATCHING);
    assert.deepEqual(await codex(bash()), {
      code: 0,
      err: "",
      out: {
        systemMessage:
          "Enforra: the actions of this month are used up. " +
          "This project only watches, so Codex goes on, but Enforra neither checks nor records its calls until there are new actions."
      }
    });
    silent(await codex(bash()));
    enforra.rule = USED_UP_PROTECTED;
    const { code, err } = await codex(before("view_image", { path: "a.png" }));
    assert.equal(code, 2);
    assert.match(err, /^Blocked by Enforra: Monthly governed action quota exceeded/u);
  });
});

test("codex.json: a check that fails or never ends stops the call, and the start of a session waits for nothing", async () => {
  const { hooks } = JSON.parse(
    await readFile(new URL("../plugin/hooks/codex.json", import.meta.url), "utf8")
  );
  const [check, start, end] = ["PreToolUse", "SessionStart", "PostToolUse"].map((event) => {
    const [
      {
        matcher = "*",
        hooks: [handler]
      }
    ] = hooks[event];
    assert.equal(matcher, "*");
    return handler;
  });
  assert.equal(check.onFailure, "block");
  assert(check.timeout > 60 * 60); // a person has an hour at most
  assert(!check.async && !end.async); // the note about an approved call is there before the next one
  assert.equal(start.async, true);
});

describe("approvals", { concurrency: true }, () => {
  test("an approved call goes on, and its end is reported without what it returned", async (t) => {
    const { enforra, codex } = await setUp(t, approval(["pending", "approved"]));
    silent(await codex(bash()));
    assert.deepEqual(enforra.steps(), ["decide", "status", "status", "claim"]);
    silent(await codex(after()));
    silent(await codex(after())); // reported once
    const [{ approval_binding_digest }] = enforra.bodies("claim");
    assert.deepEqual(enforra.bodies("result"), [{ status: "executed", approval_binding_digest }]);
  });

  test("no approval, no call", async (t) => {
    const { enforra, codex } = await setUp(t, approval(["pending", "rejected"]));
    refused(await codex(bash()), "a reviewer rejected this action.");
    enforra.rule = approval(["pending"]);
    refused(
      await codex(bash(), { ENFORRA_CODEX_APPROVAL_MINUTES: "0.05" }),
      "nobody approved this action within 0.05 minutes."
    );
    assert(!enforra.steps().includes("claim"));
  });
});

describe("without a decision", { concurrency: true }, () => {
  for (const [name, rule, options, problem] of [
    [
      "no key",
      ALLOW,
      { ENFORRA_API_KEY: "" },
      /There is no API key yet\. Write ENFORRA_API_KEY=\.\.\. into ~\/\.codex\/\.env and start Codex again\.$/u
    ],
    [
      "wrong key",
      { http: 401 },
      {},
      /Enforra did not accept the API key\. Change ENFORRA_API_KEY and start Codex again\.$/u
    ],
    [
      "no server",
      ALLOW,
      { ENFORRA_API_BASE: "http://127.0.0.1:9" },
      /Enforra could not be reached at http:\/\/127\.0\.0\.1:9 \(.+\)\.$/u
    ]
  ]) {
    test(`${name}: what changes something stops, reading goes on and says so`, async (t) => {
      const { codex } = await setUp(t, rule);
      const [write, read] = await Promise.all([
        codex(patch("*** Add File: a", "+x"), options),
        codex(before("view_image", { path: "a.png" }), options)
      ]);
      assert.deepEqual([write.code, write.out], [2, undefined]);
      assert.match(write.err, /^Blocked by Enforra: no decision, so the call did not run\. /u);
      assert.match(write.err, problem);
      assert.deepEqual([read.code, read.err, Object.keys(read.out)], [0, "", ["systemMessage"]]);
      assert.match(read.out.systemMessage, /^Enforra did not check this call of view_image\. /u);
      assert.match(read.out.systemMessage, problem);
    });
  }

  test("an event that makes no sense stops the call", async (t) => {
    const { codex } = await setUp(t);
    const { code, err, out } = await codex("no JSON");
    assert.deepEqual([code, out], [2, undefined]);
    assert.match(err, /^Blocked by Enforra: the check itself failed \(.+\)\.$/u);
  });
});

describe("what Enforra gets to know", { concurrency: true }, () => {
  test("a shell command", async (t) => {
    const { enforra, codex } = await setUp(t);
    await codex(bash("npm test", { agent_id: "a1", agent_type: "default" }));
    const { path, body, headers } = enforra.requests.at(-1);
    assert.equal(path, "/v1/decide");
    assert.deepEqual(body, {
      agent_key: "codex",
      tool_name: "Bash",
      args_summary: { command: "npm test", targetSummary: "npm test" },
      context: {
        environment: "development",
        workflow_run_id: COMMON.session_id,
        working_directory: COMMON.cwd,
        permission_mode: "default",
        subagent: "default",
        enforra_guard: { version: 1, placement: "execution_boundary" }
      }
    });
    assert.equal(headers.authorization, `Bearer ${API_KEY}`);
    assert.match(headers["user-agent"], /^enforra-guard-codex\/\d/u);
  });

  test("a patch: the names of its files and what happens to them, never a line of it", async (t) => {
    const { enforra, codex } = await setUp(t);
    await codex(
      patch(
        "*** Update File: src/a.ts",
        "@@ class Company",
        "-old of the company",
        "+new of the company"
      )
    );
    await codex(patch("*** Add File: b.txt", "+of the company", "*** Delete File: /etc/c"));
    const [one, two] = enforra.bodies("decide");
    const hidden = /^\[hidden: \d+ characters, fingerprint [0-9a-f]{16}\]$/u;
    for (const { args_summary: args } of [one, two]) {
      assert.match(args.patch, hidden);
      delete args.patch;
    }
    const at = (name) => `${COMMON.cwd}/${name}`;
    assert.deepEqual(
      [one.tool_name, one.args_summary],
      ["Edit", { file_path: at("src/a.ts"), change: "update", targetSummary: at("src/a.ts") }]
    );
    assert.deepEqual(
      [two.tool_name, two.args_summary],
      [
        "Edit",
        {
          file_path: [at("b.txt"), "/etc/c"],
          change: ["add", "delete"],
          targetSummary: `2 files: ${at("b.txt")}, /etc/c`
        }
      ]
    );
    assert(!/company/iu.test(JSON.stringify(enforra.requests)));
  });

  test("a yes or a no about the texts in a patch, also behind the sign of a line", async (t) => {
    const { enforra, codex } = await setUp(t);
    await codex(patch("*** Add File: a", "+4111 1111 1111 1111"));
    await codex(patch("*** Add File: a", "+4111 1111 1111 1112"));
    await codex(
      bash(`apply_patch <<'EOF'\n${inPatch("*** Add File: .env", "+DB_PASSWORD=hunter2")}\nEOF`)
    );
    const [card, none, password] = enforra.bodies("decide").map(({ context }) => context.content);
    assert.deepEqual([card.contains_payment_card, card.contains_credentials], [true, false]);
    assert.deepEqual([none.contains_payment_card, none.contains_credentials], [false, false]);
    assert.deepEqual(
      [password.contains_payment_card, password.contains_credentials],
      [false, true]
    );
    assert(!/4111|hunter2/u.test(JSON.stringify(enforra.requests)));
  });

  test("a patch that cannot be read is stopped under protection, and goes on where Enforra only watches", async (t) => {
    const unclear = [
      patch("*** Copy File: a", "*** Add File: b"),
      before("apply_patch", { command: "nothing" }),
      before("apply_patch", { command: 7 }),
      before("apply_patch"),
      before("apply_patch", undefined, { tool_input: undefined })
    ];
    const { enforra, codex } = await setUp(t);
    for (const event of unclear)
      refused(
        await codex(event),
        "it is not clear which files this patch changes, so the call did not run."
      );
    enforra.rule = BLOCK;
    refused(await codex(unclear[0]), "Matched policy: Not this one");
    enforra.rule = { ...ALLOW, enforcement_mode: "observe" };
    for (const event of unclear) silent(await codex(event));
    assert(!/Copy File/u.test(JSON.stringify(enforra.requests)));
  });

  test("a subagent has one name, and its instructions stay here", async (t) => {
    const { enforra, codex } = await setUp(t);
    for (const tool of ["spawn_agent", "multi_agent_v1spawn_agent", "collaborationspawn_agent"]) {
      const input = {
        agent_type: "worker",
        message: "of the company",
        items: [{ type: "text", text: "of the company" }]
      };
      await codex(before(tool, input), { ENFORRA_CODEX_SEND: "message, items, text" }); // also when you say so
    }
    const checks = enforra.bodies("decide");
    assert.deepEqual(
      checks.map((body) => [body.tool_name, body.args_summary.agent_type]),
      Array(3).fill(["Agent", "worker"])
    );
    assert(!/of the company/u.test(JSON.stringify(enforra.requests)));
  });

  for (const given of ['{"channel":"general","text":"Hi Jane, your invoice', ["Hi Jane"], 7]) {
    test(`arguments that are no JSON object stay here: ${JSON.stringify(given)}`, async (t) => {
      const { enforra, codex } = await setUp(t);
      const call = before("mcp__chat__send_message", given);
      refused(
        await codex(call),
        "the arguments are not a JSON object, so they could not be checked."
      );
      enforra.rule = { ...ALLOW, enforcement_mode: "observe" };
      silent(await codex(call));
      const [first] = enforra.bodies("decide");
      assert.deepEqual([first.tool_name, first.args_summary], ["mcp__chat__send_message", {}]);
      assert.equal(first.context.message.contains_credentials, false); // the text was looked at here
      assert(!/Jane/u.test(JSON.stringify(enforra.requests)));
    });
  }

  test("a tool of an MCP server", async (t) => {
    const { enforra, codex } = await setUp(t);
    await codex(before("mcp__github__create_issue", { title: "Help" }));
    const [{ agent, tools }] = enforra.bodies("register");
    assert.equal(agent.key, "codex");
    assert.deepEqual(
      tools.map(({ name, system }) => [name, system]),
      [["mcp__github__create_issue", "github"]]
    );
    const [{ tool_name, args_summary, context }] = enforra.bodies("decide");
    assert.deepEqual([tool_name, args_summary], ["mcp__github__create_issue", { title: "Help" }]);
    assert.deepEqual(
      [context.mcp_server_key, context.mcp_server_name, context.mcp_tool],
      ["github", "github", "create_issue"]
    );
  });

  test("its tools when a session starts, once", async (t) => {
    const { enforra, codex } = await setUp(t);
    silent(await codex(START));
    silent(await codex(START));
    silent(await codex(bash()));
    const [{ agent, tools }, ...more] = enforra.bodies("register");
    assert.deepEqual(more, []);
    assert.deepEqual(agent, { key: "codex", name: "codex", environment: "development" });
    assert.deepEqual(
      tools.map(({ name }) => name),
      Object.keys(TOOLS)
    );
    assert(tools.every((tool) => tool.description && tool.system === "Codex"));
  });

  test("what Codex does for itself costs no request, and a tool nobody has heard of is checked", async (t) => {
    const { enforra, codex } = await setUp(t, BLOCK);
    for (const tool of [
      "update_plan",
      "multi_agent_v1wait_agent",
      "collaborationsend_message",
      "clocksleep",
      "codex_settingsupdate"
    ]) {
      assert(NOT_CHECKED.has(tool));
      silent(await codex(before(tool)));
    }
    assert.deepEqual(enforra.requests, []);
    refused(await codex(before("something_new")), "Matched policy: Not this one");
  });
});

/** The rules by which Codex reads a patch: codex-rs/apply-patch/src/parser.rs */
describe("the files of a patch", () => {
  const at = (path) => `/w/${path}`;
  const read = (command, more) => {
    const {
      input: { file_path: files, change },
      problem
    } = callIn({ tool_name: "apply_patch", tool_input: { command }, cwd: "/w", ...more });
    return problem
      ? "unclear"
      : [files].flat().map((file, index) => [[change].flat()[index], file]);
  };

  for (const [name, lines, files] of [
    ["a new file", ["*** Add File: a", "+x"], [["add", at("a")]]],
    ["a changed one", ["*** Update File: a", "@@", "-x", "+y"], [["update", at("a")]]],
    ["a deleted one", ["*** Delete File: a"], [["delete", at("a")]]],
    [
      "a moved one",
      ["*** Update File: a", "*** Move to: b/c", "@@", "-x", "+y"],
      [
        ["move", at("a")],
        ["add", at("b/c")]
      ]
    ],
    [
      "several",
      [
        "*** Add File: a",
        "+x",
        "*** Delete File: b",
        "*** Update File: c",
        "-x",
        "*** Delete File: d"
      ],
      [
        ["add", at("a")],
        ["delete", at("b")],
        ["update", at("c")],
        ["delete", at("d")]
      ]
    ],
    [
      "outside of the folder",
      ["*** Delete File: ../b", "*** Delete File: /etc/passwd", "*** Delete File: x/../../c"],
      [
        ["delete", "/b"],
        ["delete", "/etc/passwd"],
        ["delete", "/c"]
      ]
    ],
    [
      "names with spaces, and spaces around a line",
      ["  *** Add File: a b.txt  ", "\t*** Delete File: c\r", "\u0085*** Delete File: d\u0085"],
      [
        ["add", at("a b.txt")],
        ["delete", at("c")],
        ["delete", at("d")]
      ]
    ],
    [
      "a new file with a patch in it",
      ["*** Add File: a", "+*** Delete File: b"],
      [["add", at("a")]]
    ],
    [
      "a changed file with a patch in it",
      [
        "*** Update File: a",
        "@@",
        " *** Delete File: b",
        "-*** Delete File: c",
        "+x",
        "*** End of File"
      ],
      [["update", at("a")]]
    ],
    [
      "a moved file with a patch in it",
      ["*** Update File: a", "*** Move to: b", " *** Delete File: c"],
      [
        ["move", at("a")],
        ["add", at("b")]
      ]
    ],
    [
      "after a deleted file, a space at the start is no sign",
      ["*** Update File: a", "-x", "*** Delete File: b", " *** Delete File: c"],
      [
        ["update", at("a")],
        ["delete", at("b")],
        ["delete", at("c")]
      ]
    ],
    [
      "for another computer",
      ["*** Environment ID: remote", "*** Add File: a", "+x"],
      [["add", at("a")]]
    ],
    ["a line nobody knows", ["*** Add File: a", "+x", "*** Copy File: b"], "unclear"],
    [
      "a line nobody knows, in a changed file",
      ["*** Update File: a", "-x", "*** Rename: b"],
      "unclear"
    ],
    ["a file without a name", ["*** Add File: a", "+x", "*** Delete File: "], "unclear"],
    ["no file at all", [], "unclear"]
  ]) {
    test(name, () => assert.deepEqual(read(inPatch(...lines)), files));
  }

  test("on another computer, the folder of this one means nothing", () => {
    assert.deepEqual(
      read(inPatch("*** Delete File: a", "*** Delete File: /b"), { tool_target_is_remote: true }),
      [
        ["delete", "a"],
        ["delete", "/b"]
      ]
    );
  });

  test("in time also when the patch is large", () => {
    const started = performance.now();
    const large = inPatch(
      "*** Update File: a",
      " x \u0085\n".repeat(200_000),
      `-${" ".repeat(1_000_000)}x`
    );
    assert.deepEqual(read(large), [["update", at("a")]]);
    callIn({ tool_name: "Bash", tool_input: { command: `apply_patch <<'EOF'\n${large}\nEOF` } });
    assert(performance.now() - started < 5_000);
  });
});

describe("a patch in a shell command", () => {
  const sent = (command) => callIn({ tool_name: "Bash", tool_input: { command } });
  const PATCH = inPatch(
    "*** Update File: src/components/a.ts",
    "@@ of the company",
    " of the company",
    "-of the company",
    "+of the company",
    "*** Delete File: b",
    "*** Add File: c",
    "+of the company"
  );
  const SHORT = inPatch(
    "*** Update File: src/components/a.ts",
    "[4 lines]",
    "*** Delete File: b",
    "*** Add File: c",
    "[1 lines]"
  );

  for (const [start, end] of [
    ["apply_patch <<'EOF'\n", "\nEOF"],
    ["applypatch <<'EOF'\n", "\nEOF\n"],
    ['apply_patch <<"P"\n', "\nP"],
    ["apply_patch <<EOF\n", "\nEOF"],
    ["  cd 'my app' && apply_patch <<'EOF'\n", "\nEOF  \n"],
    ["cd \"my app\" && apply_patch <<'EOF'\n", "\nEOF"],
    ["cd ../app  &&  apply_patch  <<'EOF'\n", "\nEOF"]
  ]) {
    test(`is sent without the texts: ${JSON.stringify(start)}`, () => {
      const { tool, input, texts, problem } = sent(start + PATCH + end);
      assert.deepEqual(
        [tool, input, problem],
        ["Bash", { command: start + SHORT + end }, undefined]
      );
      assert.equal(texts.join().match(/^of the company$/gmu).length, 4);
    });
  }

  const inCommand =
    (start, end = "\nEOF") =>
    (text) =>
      `${start}${text}${end}`;
  for (const [name, command] of [
    ["more commands behind it", inCommand("apply_patch <<'EOF'\n", "\nEOF\nrm -rf /")],
    ["more commands on its line", inCommand("apply_patch <<'EOF' && rm -rf /\n")],
    ["more commands before it", inCommand("rm -rf /\napply_patch <<'EOF'\n")],
    [
      "more commands before the folder",
      inCommand("cd a && rm -rf / && true\napply_patch <<'EOF'\n")
    ],
    ["more commands behind the folder", inCommand("cd a && rm -rf / && apply_patch <<'EOF'\n")],
    ["a folder that the shell works out", inCommand("cd $(rm -rf /) && apply_patch <<'EOF'\n")],
    ["an end in the middle", inCommand("apply_patch <<'EOF'\n", "\nEOF\nrm -rf /\nEOF")],
    ["another program that hands it over", inCommand("cat <<'EOF' | apply_patch\n")],
    ["a variable", inCommand("PATCH='", '\'\nprintf %s "$PATCH" | apply_patch')],
    ["an argument", inCommand("apply_patch '", "'; echo done")],
    ["PowerShell", inCommand("@'\n", "\n'@ | apply_patch")],
    [
      "two patches",
      (text) => `apply_patch <<'EOF'\n${text}\nEOF\nrm -rf /\napply_patch <<'EOF'\n${text}\nEOF`
    ]
  ]) {
    test(`does not run under protection, and is sent without the texts: ${name}`, () => {
      const { tool, input, texts, problem } = sent(command(PATCH));
      assert.deepEqual([tool, input], ["Bash", { command: command(SHORT) }]);
      assert.match(texts.join(), /of the company/u);
      assert.match(problem, /^a patch has to stand alone/u);
    });
  }

  for (const [name, text] of [
    ["a command that the shell puts into it", inPatch("*** Add File: a", "+$(rm -rf /)")],
    ["a command in backticks", inPatch("*** Add File: a", "+`rm -rf /`")]
  ]) {
    test(`does not run under protection: ${name}`, () => {
      const { input, problem } = sent(`apply_patch <<EOF\n${text}\nEOF`);
      assert.deepEqual(input, {
        command: `apply_patch <<EOF\n${inPatch("*** Add File: a", "[1 lines]")}\nEOF`
      });
      assert.match(problem, /^a patch has to stand alone/u);
    });
  }

  for (const [name, command, expected] of [
    [
      "a line that Codex does not know",
      inPatch("*** Add File: a", "*** Run: of the company"),
      inPatch("*** Add File: a", "[1 lines]")
    ],
    [
      "a patch in a patch",
      inPatch("*** Update File: a", " *** End Patch", " of the company"),
      inPatch("*** Update File: a", "[2 lines]")
    ],
    [
      "no end",
      "*** Begin Patch\n*** Add File: a\n+of the company\n+of the company",
      "*** Begin Patch\n*** Add File: a\n[2 lines]"
    ],
    [
      "all in one line",
      "$'*** Begin Patch\\n*** Add File: a\\n+of the company\\n*** End Patch'",
      "$'*** Begin Patch\n[1 lines]"
    ],
    [
      "the word that ends it, with a space in front",
      `apply_patch <<'EOF'\n${inPatch("*** Update File: a", " EOF", " of the company")}\nEOF`,
      `apply_patch <<'EOF'\n${inPatch("*** Update File: a", "[2 lines]")}\nEOF`
    ],
    [
      "a word that ends it behind a tab",
      "apply_patch <<-'EOF'\n*** Begin Patch\n*** Add File: a\n+of the company\n\tEOF\nrm -rf /",
      "apply_patch <<-'EOF'\n*** Begin Patch\n*** Add File: a\n[1 lines]\n\tEOF\nrm -rf /"
    ],
    [
      "an end with a word behind it",
      "*** Begin Patch\n*** Add File: a\n+of the company\n*** End Patch typo\n+of the company",
      "*** Begin Patch\n*** Add File: a\n[3 lines]"
    ],
    [
      "an end like the one of another quote",
      "*** Begin Patch\n*** Add File: a\n*** End Patch' typo\n+of the company",
      "*** Begin Patch\n*** Add File: a\n[2 lines]"
    ],
    [
      "no line between the texts and the end",
      "*** Begin Patch\n+of the company\n*** End Patch",
      "*** Begin Patch\n[1 lines]\n*** End Patch"
    ]
  ]) {
    test(`no text is sent, also with ${name}`, () => {
      const { input, problem } = sent(`apply_patch ${command}`);
      assert.deepEqual(input, { command: `apply_patch ${expected}` });
      assert.match(problem, /^a patch has to stand alone/u);
    });
  }

  test("a patch without an end hides no command behind it", () => {
    const { input, problem } = sent(
      "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: a\n+of the company\n*** End Patch typo\nEOF\nrm -rf /"
    );
    assert.deepEqual(input, {
      command: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: a\n[2 lines]\nEOF\nrm -rf /"
    });
    assert.match(problem, /^a patch has to stand alone/u);
  });

  for (const [name, command] of [
    ["another program", `cat <<'EOF'\n${PATCH}\nEOF`],
    ["no patch", "grep -rn apply_patch src"],
    ["something that is no patch", "apply_patch <<'EOF'\nrm -rf /\nEOF"]
  ]) {
    test(`is sent as it is with ${name}`, () =>
      assert.deepEqual(sent(command), { tool: "Bash", input: { command } }));
  }

  test("stops only under protection, and nothing of it is sent", async (t) => {
    const { enforra, codex } = await setUp(t);
    const mixed = bash(`apply_patch <<'EOF'\n${PATCH}\nEOF\necho done`);
    refused(
      await codex(mixed),
      "a patch has to stand alone, so the call did not run. " +
        "Use the tool apply_patch, or only apply_patch <<'EOF' with the patch and no other commands."
    );
    enforra.rule = { ...ALLOW, enforcement_mode: "observe" };
    silent(await codex(mixed));
    silent(await codex(bash(`apply_patch <<'EOF'\n${PATCH}\nEOF`)));
    assert(!/of the company/u.test(JSON.stringify(enforra.requests)));
  });
});

describe("scripts", { concurrency: true }, () => {
  const folderWith = async (data, files) => {
    const cwd = join(data, "work");
    await mkdir(cwd);
    for (const [name, text] of Object.entries(files)) await writeFile(join(cwd, name), text);
    return { cwd };
  };

  test("are looked into where the command runs", async (t) => {
    const { enforra, data, codex } = await setUp(t);
    const here = await folderWith(data, { "cleanup.sh": "rm -r /data\n" });
    await codex(bash("bash cleanup.sh", here));
    await codex(bash("bash cleanup.sh", { ...here, tool_target_is_remote: true })); // the file here is not the one that runs there
    const [script, remote] = enforra.bodies("decide").map(({ context }) => context.script);
    assert.deepEqual([script.deletes_data, script.not_read], [true, false]);
    assert.equal(remote.not_read, true);
  });

  test("do not run when they are changed while a person decides", async (t) => {
    const { enforra, data, codex } = await setUp(t);
    const here = await folderWith(data, { "x.sh": "echo 1\n" });
    enforra.rule = () => {
      writeFile(join(here.cwd, "x.sh"), "echo 2\n");
      return approval(["pending", "approved"]);
    };
    refused(
      await codex(bash("bash x.sh", here)),
      "the script changed after it was checked, so the call did not run. Run it again to check the new one."
    );
    assert.deepEqual(
      enforra.bodies("result").map(({ status }) => status),
      ["failed"]
    );
  });
});

describe("settings", { concurrency: true }, () => {
  test("from the environment, under names of their own", async (t) => {
    const { enforra, data, codex } = await setUp(t);
    const log = join(data, "sent.jsonl");
    await codex(before("mcp__crm__add", { comment: "one", greeting: "two", body: "three" }), {
      ENFORRA_CODEX_API_KEY: "enf_cloud_only_for_codex",
      ENFORRA_CODEX_AGENT_KEY: "codex-jane",
      ENFORRA_CODEX_ENVIRONMENT: "production",
      ENFORRA_CODEX_SEND: "comment",
      ENFORRA_CODEX_HIDE: "greeting",
      ENFORRA_CODEX_SENT_LOG: log,
      // For the agent you build, and for Claude Code.
      ENFORRA_AGENT_KEY: "support-agent",
      ENFORRA_AGENT_ENVIRONMENT: "staging",
      CLAUDE_PLUGIN_OPTION_AGENT_KEY: "claude-code-jane"
    });
    const { body, headers } = enforra.requests.at(-1);
    assert.deepEqual(
      [body.agent_key, body.context.environment, body.args_summary.comment],
      ["codex-jane", "production", "one"]
    );
    assert.match(body.args_summary.greeting, /^\[hidden: /u);
    assert.match(body.args_summary.body, /^\[text: /u);
    assert.equal(headers.authorization, "Bearer enf_cloud_only_for_codex");
    const written = await readFile(log, "utf8");
    assert.equal(written.trim().split("\n").length, 2);
    assert(!written.includes("enf_cloud_only_for_codex"));
  });

  test("in the ways people write them", async (t) => {
    const { enforra, codex } = await setUp(t);
    const person = { customer: { name: "Jane", iban: "DE1" } };
    await codex(before("mcp__crm__add", person), {
      ENFORRA_CODEX_HIDE: "args.name, customer.iban"
    });
    assert(!/Jane|DE1/u.test(JSON.stringify(enforra.requests)));

    for (const off of ["false", "False", "0", "no", "OFF"]) {
      const asked = enforra.steps().length;
      silent(
        await codex(before("view_image", { path: "a.png" }), { ENFORRA_CODEX_CHECK_READS: off })
      );
      assert.equal(enforra.steps().length, asked, off);
    }

    enforra.rule = approval(["pending"]);
    const { err } = await codex(bash(), { ENFORRA_CODEX_APPROVAL_MINUTES: "0.001m" });
    assert.match(err, /nobody approved this action within 0\.001 minutes/u);
  });

  test("a sent log that cannot be written is told once, also together with a refusal", async (t) => {
    const { enforra, data, codex } = await setUp(t, BLOCK);
    const nowhere = { ENFORRA_CODEX_SENT_LOG: join(data, "missing/sent.jsonl") };
    const { code, err } = await codex(bash(), nowhere);
    assert.equal(code, 2);
    assert.match(
      err,
      /^Blocked by Enforra: Matched policy: Not this one\nWhat is sent to Enforra cannot be written to .+ENOENT/u
    );
    refused(await codex(bash(), nowhere), "Matched policy: Not this one");
    enforra.rule = ALLOW;
    const { out } = await codex(bash("ls", { session_id: "another" }), nowhere);
    assert.match(out.systemMessage, /^What is sent to Enforra cannot be written to /u);
  });

  test("calls that only read are checked unless you turn that off", async (t) => {
    const { enforra, codex } = await setUp(t, BLOCK);
    const reading = ["view_image", "read_mcp_resource", "memoriesread", "skillsread"];
    assert(reading.every((tool) => READS.has(tool)));
    for (const tool of reading) refused(await codex(before(tool)), "Matched policy: Not this one");
    const { length } = enforra.requests;
    for (const tool of reading)
      silent(await codex(before(tool), { ENFORRA_CODEX_CHECK_READS: "false" }));
    assert.equal(enforra.requests.length, length);
    refused(
      await codex(bash("cat a"), { ENFORRA_CODEX_CHECK_READS: "false" }),
      "Matched policy: Not this one"
    );
  });

  test("notes are in the folder that Codex gives the plugin", async (t) => {
    const { data, codex } = await setUp(t);
    await codex(START);
    assert.match((await readdir(data)).join(), /^tools-[0-9a-f]{16}\.json$/u);
  });

  test("or in the folder of Codex, for a hook that a company sets for everybody", async (t) => {
    const { enforra, data, codex } = await setUp(t, approval(["approved"]));
    const managed = { PLUGIN_DATA: undefined, CODEX_HOME: data };
    silent(await codex(bash(), managed));
    silent(await codex(after(), managed));
    assert.deepEqual(enforra.steps(), ["decide", "status", "claim", "result"]);
    assert.deepEqual(await readdir(data), ["enforra-guard"]);
    silent(await codex(bash(), { PLUGIN_DATA: undefined, HOME: data }));
    assert.deepEqual((await readdir(join(data, ".codex/enforra-guard"))).length, 2);
  });
});
