/** The hook on its own: started as Claude Code starts it, with the JSON from its documentation. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALLOW,
  approval,
  BLOCK,
  FakeEnforra,
  USED_UP_PROTECTED,
  USED_UP_WATCHING
} from "./fake-enforra.mjs";

const HOOK = fileURLToPath(new URL("../plugin/hooks/enforra.mjs", import.meta.url));
const API_KEY = "enf_cloud_test_0123456789abcdef";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// https://code.claude.com/docs/en/hooks
const COMMON = {
  session_id: "abc123",
  prompt_id: "550e8400-e29b-41d4-a716-446655440000",
  transcript_path: "/home/user/.claude/projects/x/transcript.jsonl",
  cwd: "/home/user/my-project",
  permission_mode: "default"
};
const BASH = {
  command: "npm test",
  description: "Run test suite",
  timeout: 120000,
  run_in_background: false
};
const TEXT = 'const secret = "of the company";';

const before = (tool_name = "Bash", tool_input = BASH, more = {}) => ({
  ...COMMON,
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input,
  tool_use_id: "toolu_01ABC123",
  ...more
});
const after = (more = {}) => ({
  ...COMMON,
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_input: BASH,
  tool_use_id: "toolu_01ABC123",
  tool_response: { stdout: "PRIVATE RESULT", stderr: "", interrupted: false, isImage: false },
  duration_ms: 12,
  ...more
});
const failed = (error) =>
  after({
    hook_event_name: "PostToolUseFailure",
    tool_response: undefined,
    error,
    is_interrupt: false
  });
const inSkill = (command) =>
  before(
    "Bash",
    { command },
    {
      hook_event_name: "PreSkillShellCommand",
      command_name: "pr-summary",
      command_source: "projectSettings",
      invoked_by: "user"
    }
  );
const START = {
  ...COMMON,
  hook_event_name: "SessionStart",
  source: "startup",
  model: "claude-opus-5"
};

/** A stand-in for Enforra, a folder for the plugin, and hook(event) to start the script. */
async function setUp(t, rule = ALLOW) {
  const enforra = await new FakeEnforra().start();
  enforra.rule = rule;
  const data = await mkdtemp(join(tmpdir(), "enforra-guard-"));
  t.after(async () => {
    enforra.stop();
    await rm(data, { recursive: true, force: true });
  });
  const hook = (event, options = {}) =>
    start(event, {
      PATH: process.env.PATH,
      CLAUDE_PLUGIN_DATA: data,
      CLAUDE_PLUGIN_OPTION_API_KEY: API_KEY,
      CLAUDE_PLUGIN_OPTION_API_BASE: enforra.url,
      ...options
    });
  return { enforra, data, hook };
}

async function start(event, env) {
  const child = spawn(process.execPath, [HOOK], { env, stdio: "pipe" });
  child.stdin.end(typeof event === "string" ? event : JSON.stringify(event));
  const [out, err, code] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise((resolve) => {
      child.on("close", resolve);
    })
  ]);
  // Whatever happens: it never allows a call by itself, and never shows the key.
  assert.doesNotMatch(out, /"permissionDecision":"(allow|ask|defer)"/u);
  assert(!(out + err).includes(API_KEY));
  return { code, err, out: out ? JSON.parse(out) : undefined };
}

async function text(stream) {
  let all = "";
  for await (const chunk of stream.setEncoding("utf8")) all += chunk;
  return all;
}

const silent = (result) => assert.deepEqual(result, { code: 0, err: "", out: undefined });
const denied = (result, reason) =>
  assert.deepEqual(result, {
    code: 0,
    err: "",
    out: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Blocked by Enforra: ${reason}`
      }
    }
  });

describe("what Enforra decides", { concurrency: true }, () => {
  test("allow stays silent, so the rules of Claude Code decide", async (t) => {
    const { enforra, hook } = await setUp(t);
    silent(await hook(before()));
    assert.deepEqual(enforra.steps(), ["decide"]);
  });

  test("log_only stays silent", async (t) => {
    const { hook } = await setUp(t, { decision: "log_only" });
    silent(await hook(before()));
  });

  test("block stops the call and says why", async (t) => {
    const { enforra, hook } = await setUp(t, BLOCK);
    denied(await hook(before()), "Matched policy: Not this one");
    assert.deepEqual(enforra.steps(), ["decide"]);
  });

  test("the reason is always one line", async (t) => {
    const { hook } = await setUp(t, { decision: "block", reason: "Two\nlines   and more" });
    denied(await hook(before()), "Two lines and more");
  });

  test("a changed argument reaches Claude Code in the complete input, without a permission", async (t) => {
    const { hook } = await setUp(t, { ...ALLOW, change: { timeout: 60000 } });
    const { out } = await hook(before());
    assert.deepEqual(out.hookSpecificOutput, {
      hookEventName: "PreToolUse",
      updatedInput: { ...BASH, timeout: 60000 },
      additionalContext: "Enforra changed the arguments of this call to keep it within a rule."
    });
  });

  test("hidden texts are back in their places when another argument changed", async (t) => {
    const { hook } = await setUp(t, { ...ALLOW, change: { replace_all: false } });
    const input = { file_path: "/a.ts", old_string: TEXT, new_string: "x", replace_all: true };
    const { out } = await hook(before("Edit", input));
    assert.deepEqual(out.hookSpecificOutput.updatedInput, { ...input, replace_all: false });
  });

  for (const answer of [
    { decision: "allow" },
    { decision: "allow", should_execute: "true" },
    { decision: "require_approval", should_execute: false, runtime_event_id: "1" },
    {}
  ]) {
    test(`an unclear answer stops the call: ${JSON.stringify(answer)}`, async (t) => {
      const { hook } = await setUp(t, { raw: JSON.stringify(answer) });
      denied(await hook(before()), "a rule does not allow this action.");
    });
  }

  test("ten calls at once get their own answers", async (t) => {
    const { enforra, hook } = await setUp(t, approval(["approved"]));
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        hook(before("Bash", { command: `echo ${n}` }, { tool_use_id: `toolu_${n}` }))
      )
    );
    results.forEach(silent);
    assert.equal(enforra.bodies("claim").length, 10);
    await Promise.all(
      Array.from({ length: 10 }, (_, n) => hook(after({ tool_use_id: `toolu_${n}` })))
    );
    assert.equal(
      new Set(enforra.bodies("result").map((body) => body.approval_binding_digest)).size,
      10
    );
  });
});

describe("a month without actions", { concurrency: true }, () => {
  const TOLD = {
    code: 0,
    err: "",
    out: {
      systemMessage:
        "Enforra: the actions of this month are used up. This project only watches, so Claude goes on, " +
        "but Enforra neither checks nor records its calls until there are new actions."
    }
  };

  test("is told once in each session where Enforra only watches", async (t) => {
    const { enforra, hook } = await setUp(t, USED_UP_WATCHING);
    assert.deepEqual(await hook(before()), TOLD);
    silent(await hook(before()));
    silent(await hook(before("Read", { file_path: "/a" })));
    silent(await hook(after()));
    assert.deepEqual(await hook(before("Bash", BASH, { session_id: "another" })), TOLD);
    assert.deepEqual(enforra.steps(), ["decide", "decide", "decide", "decide"]);
  });

  test("is told once, also when ten calls find out at once", async (t) => {
    const { hook } = await setUp(t, USED_UP_WATCHING);
    const results = await Promise.all(Array.from({ length: 10 }, () => hook(before())));
    assert.equal(results.filter(({ out }) => out).length, 1);
    assert(results.every(({ code }) => code === 0));
  });

  test("is not told to a subagent, where you would not see it", async (t) => {
    const { hook } = await setUp(t, USED_UP_WATCHING);
    silent(await hook(before("Bash", BASH, { agent_id: "a1", agent_type: "Explore" })));
    assert.deepEqual(await hook(before("Bash", BASH, { agent_type: "my-agent" })), TOLD); // claude --agent my-agent
  });

  test("is not told while there are some actions left", async (t) => {
    const nearly = {
      decision: "allow",
      should_execute: true,
      runtime_event_id: "1",
      quota_warning: true
    };
    const { hook } = await setUp(t, { raw: JSON.stringify(nearly) });
    silent(await hook(before()));
  });

  test("stops every call under protection, reading too", async (t) => {
    const { hook } = await setUp(t, USED_UP_PROTECTED);
    const reason =
      "Monthly governed action quota exceeded (10000/10000). Purchase additional actions or upgrade your plan to continue.";
    denied(await hook(before()), reason);
    denied(await hook(before("Read", { file_path: "/a" })), reason);
  });

  test("sessions of other days are forgotten", async (t) => {
    const { hook, data } = await setUp(t, USED_UP_WATCHING);
    await hook(before());
    const [name] = await readdir(join(data, "sessions"));
    await hook(START);
    assert.deepEqual(await readdir(join(data, "sessions")), [name]);
    await utimes(
      join(data, "sessions", name),
      new Date(),
      new Date(Date.now() - ONE_DAY_MS - 1000)
    );
    await hook(START);
    assert.deepEqual(await readdir(join(data, "sessions")), []);
  });
});

describe("approvals", { concurrency: true }, () => {
  test("an approved call goes on, and its end is reported without what it returned", async (t) => {
    const { enforra, hook } = await setUp(t, approval(["pending", "approved"]));
    silent(await hook(before()));
    assert.deepEqual(enforra.steps(), ["decide", "status", "status", "claim"]);
    silent(await hook(after()));
    const [{ approval_binding_digest }] = enforra.bodies("claim");
    assert.deepEqual(enforra.bodies("result"), [{ status: "executed", approval_binding_digest }]);
    silent(await hook(after())); // reported once
    assert.equal(enforra.bodies("result").length, 1);
  });

  for (const [error, told] of [
    ["Exit code 1\nError: Cannot find module 'express'", "Exit code 1"],
    ["The file of the company was not found", "ToolError"]
  ]) {
    test(`a failed call is reported as "${told}", without its text`, async (t) => {
      const { enforra, hook } = await setUp(t, approval(["approved"]));
      await hook(before());
      silent(await hook(failed(error)));
      const [{ status, error_message }] = enforra.bodies("result");
      assert.deepEqual([status, error_message], ["failed", told]);
    });
  }

  test("a call that needed no approval is not reported", async (t) => {
    const { enforra, hook } = await setUp(t);
    await hook(before());
    silent(await hook(after()));
    assert.deepEqual(enforra.steps(), ["decide"]);
  });

  test("an approved call with a changed argument", async (t) => {
    const { hook } = await setUp(t, approval(["approved"], { change: { timeout: 60000 } }));
    assert.equal((await hook(before())).out.hookSpecificOutput.updatedInput.timeout, 60000);
  });

  for (const [name, rule, reason] of [
    ["rejected", approval(["pending", "rejected"]), "a reviewer rejected this action."],
    ["expired", approval(["expired"]), "the request for approval expired before anyone answered."],
    [
      "another action",
      approval(["approved"], { statusDigest: "another" }),
      "the approval belongs to another action."
    ],
    [
      "already used",
      approval(["approved"], { claimStatus: 409 }),
      "the approval could not be used. " +
        "Enforra answered 409: Approval has already been claimed for execution."
    ],
    [
      "an unclear claim",
      approval(["approved"], { claimed: "maybe" }),
      "the approval could not be used."
    ]
  ]) {
    test(`no approval, no call: ${name}`, async (t) => {
      const { hook, data } = await setUp(t, rule);
      denied(await hook(before()), reason);
      assert(!(await readdir(data)).includes("calls"));
    });
  }

  test("nobody answers in time", async (t) => {
    const { enforra, hook } = await setUp(t, approval(["pending"]));
    denied(
      await hook(before(), { CLAUDE_PLUGIN_OPTION_APPROVAL_MINUTES: "0.05" }),
      "nobody approved this action within 0.05 minutes."
    );
    assert(enforra.steps().length >= 3);
    assert(!enforra.steps().includes("claim"));
  });

  test("a short outage while waiting does no harm", async (t) => {
    const { hook } = await setUp(t, approval(["error", "approved"]));
    silent(await hook(before()));
  });

  test("an outage until the end stops the call", async (t) => {
    const { hook } = await setUp(t, approval(["error"]));
    denied(
      await hook(before(), { CLAUDE_PLUGIN_OPTION_APPROVAL_MINUTES: "0" }),
      "the approval could not be used. " + "Enforra answered 503: Not now"
    );
  });

  test("approved calls that never ran are forgotten after a day", async (t) => {
    const { hook, data } = await setUp(t, approval(["approved"]));
    await hook(before());
    await hook(before("Bash", BASH, { tool_use_id: "toolu_old" }));
    const [first, second] = await readdir(join(data, "calls"));
    await utimes(join(data, "calls", first), new Date(), new Date(Date.now() - ONE_DAY_MS - 1000));
    await hook(START);
    assert.deepEqual(await readdir(join(data, "calls")), [second]);
  });
});

describe("without a decision", { concurrency: true }, () => {
  const NO_KEY = { CLAUDE_PLUGIN_OPTION_API_KEY: "" };
  const NOBODY = { CLAUDE_PLUGIN_OPTION_API_BASE: "http://127.0.0.1:9" };
  for (const [name, rule, options, problem] of [
    ["server error", { http: 500 }, {}, /Enforra answered 500: Something went wrong$/u],
    ["too many requests", { http: 429 }, {}, /Enforra answered 429: Something went wrong$/u],
    [
      "wrong key",
      { http: 401 },
      {},
      /Enforra did not accept the API key\. Run \/plugin configure enforra-guard@enforra to change it\.$/u
    ],
    ["not JSON", { raw: "<html>" }, {}, /Enforra sent an answer that could not be read\.$/u],
    ["a list", { raw: "[]" }, {}, /Enforra sent an answer that could not be read\.$/u],
    [
      "arguments that are none",
      { raw: '{"should_execute":true,"effective_args":"rm"}' },
      {},
      /Enforra sent an answer that could not be read\.$/u
    ],
    [
      "no answer",
      { ...ALLOW, delayMs: 11_000 },
      {},
      /Enforra did not answer within 10 seconds\.$/u
    ],
    [
      "no server",
      ALLOW,
      NOBODY,
      /Enforra could not be reached at http:\/\/127\.0\.0\.1:9 \(.+\)\.$/u
    ],
    [
      "no key",
      ALLOW,
      NO_KEY,
      /There is no API key yet\. Run \/plugin configure enforra-guard@enforra, or set ENFORRA_API_KEY\.$/u
    ]
  ]) {
    test(`${name}: what changes something stops, reading goes on and says so`, async (t) => {
      const { hook } = await setUp(t, rule);
      const [write, read] = await Promise.all([
        hook(before("Write", { file_path: "/a", content: "x" }), options),
        hook(before("Read", { file_path: "/a" }), options)
      ]);
      const { permissionDecision, permissionDecisionReason } = write.out.hookSpecificOutput;
      assert.equal(permissionDecision, "deny");
      assert.match(
        permissionDecisionReason,
        /^Blocked by Enforra: no decision, so the call did not run\. /u
      );
      assert.match(permissionDecisionReason, problem);
      assert.deepEqual(Object.keys(read.out), ["systemMessage"]);
      assert.match(read.out.systemMessage, /^Enforra did not check this call of Read\. /u);
      assert.match(read.out.systemMessage, problem);
    });
  }

  for (const http of [301, 302, 303, 307, 308]) {
    test(`a redirect (${http}) does not carry the key to another address`, async (t) => {
      const other = await setUp(t);
      const { hook } = await setUp(t, { http, location: `${other.enforra.url}/v1/decide` });
      assert.equal((await hook(before())).out.hookSpecificOutput.permissionDecision, "deny");
      assert.deepEqual(other.enforra.requests, []);
    });
  }

  test("arguments that are too large stop the call", async (t) => {
    const { enforra, hook } = await setUp(t);
    denied(
      await hook(before("Bash", { command: "x".repeat(131_072) })),
      "no decision, so the call did not run. " +
        "The arguments are too large to check, Enforra reads up to 128 KB."
    );
    assert.deepEqual(enforra.steps(), []);
  });

  test("a large file is no problem, because its text is not sent", async (t) => {
    const { hook } = await setUp(t);
    silent(await hook(before("Write", { file_path: "/a", content: "ü".repeat(3_000_000) })));
  });

  for (const event of [
    "",
    "no JSON",
    '{"hook_event_name":"PreToolUse"}',
    '{"hook_event_name":"PreToolUse","tool_name":7}'
  ]) {
    test(`an event that makes no sense stops the call: ${event}`, async (t) => {
      const { hook } = await setUp(t);
      const { code, err, out } = await hook(event);
      assert.equal(code, 2);
      assert.match(err, /^Blocked by Enforra: the check itself failed \(.+\)\.$/u);
      assert.equal(out, undefined);
    });
  }
});

describe("what Enforra gets to know", { concurrency: true }, () => {
  test("a shell command", async (t) => {
    const { enforra, hook } = await setUp(t);
    await hook(
      before(
        "Bash",
        { ...BASH, command: 'echo "Grüße 👋"' },
        { agent_id: "a1", agent_type: "Explore" }
      )
    );
    const { path, body, headers } = enforra.requests.at(-1);
    assert.equal(path, "/v1/decide");
    assert.deepEqual(body, {
      agent_key: "claude-code",
      tool_name: "Bash",
      args_summary: { ...BASH, command: 'echo "Grüße 👋"', targetSummary: 'echo "Grüße 👋"' },
      context: {
        environment: "development",
        workflow_run_id: "abc123",
        working_directory: "/home/user/my-project",
        permission_mode: "default",
        subagent: "Explore",
        enforra_guard: { version: 1, placement: "execution_boundary" }
      }
    });
    assert.equal(headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(headers["x-enforra-constraint-version"], "1");
  });

  for (const [tool, input, sent] of [
    ["Write", { file_path: "/a", content: TEXT }, { file_path: "/a", targetSummary: "/a" }],
    [
      "Edit",
      { file_path: "/a", old_string: TEXT, new_string: TEXT },
      { file_path: "/a", targetSummary: "/a" }
    ],
    [
      "NotebookEdit",
      { notebook_path: "/n", new_source: TEXT },
      { notebook_path: "/n", targetSummary: "/n" }
    ],
    [
      "Agent",
      { description: "Look", prompt: TEXT },
      { description: "Look", targetSummary: "Look" }
    ],
    ["SendMessage", { to: "main", message: TEXT }, { to: "main" }]
  ]) {
    test(`${tool}: never the text itself`, async (t) => {
      const { enforra, hook } = await setUp(t);
      await hook(before(tool, input));
      const [{ args_summary: args }] = enforra.bodies("decide");
      for (const [name, value] of Object.entries(input)) {
        if (value === TEXT)
          assert.match(args[name], /^\[hidden: 32 characters, fingerprint [0-9a-f]{16}\]$/u);
        else assert.equal(args[name], sent[name]);
      }
      assert.equal(args.targetSummary, sent.targetSummary);
      assert(!JSON.stringify(enforra.requests).includes("of the company"));
    });
  }

  test("the same text has the same fingerprint, under another key it has another one", async (t) => {
    const { enforra, hook } = await setUp(t);
    const write = before("Write", { file_path: "/a", content: TEXT });
    await hook(write);
    await hook(write);
    await hook(write, { CLAUDE_PLUGIN_OPTION_API_KEY: "another" });
    const [first, second, third] = enforra
      .bodies("decide")
      .map((body) => body.args_summary.content);
    assert.equal(first, second);
    assert.notEqual(first, third);
  });

  test("a tool of an MCP server", async (t) => {
    const { enforra, hook } = await setUp(t);
    const mcp_server = { name: "github", source: "project" };
    await hook(before("mcp__github__create_issue", { title: "Help" }, { mcp_server }));
    const [{ agent, source, tools }] = enforra.bodies("register");
    assert.deepEqual([agent.key, source], ["claude-code", "sdk"]);
    assert.deepEqual(tools, [
      {
        name: "mcp__github__create_issue",
        display_name: "mcp__github__create_issue",
        system: "github",
        environment: "development"
      }
    ]);
    const [{ tool_name, args_summary, context }] = enforra.bodies("decide");
    assert.equal(tool_name, "mcp__github__create_issue");
    assert.deepEqual(args_summary, { title: "Help" });
    assert.deepEqual(
      [context.mcp_server_key, context.mcp_server_name, context.mcp_tool],
      ["github", "github", "create_issue"]
    );
  });

  test("a name Enforra would not accept is made to fit", async (t) => {
    const { enforra, hook } = await setUp(t);
    silent(await hook(before("mcp__my server__do/it", {})));
    silent(await hook(before(`mcp__long__${"x".repeat(200)}`, {})));
    const [first, second] = enforra.bodies("decide").map((body) => body.tool_name);
    assert.equal(first, "mcp__my_server__do_it");
    assert.match(second, /^mcp__long__x+-[0-9a-f]{16}$/u);
    assert.equal(second.length, 128);
  });

  test("a command inside a skill", async (t) => {
    const { enforra, hook } = await setUp(t);
    silent(await hook(inSkill("gh pr diff")));
    const [{ tool_name, args_summary, context }] = enforra.bodies("decide");
    assert.deepEqual(
      [tool_name, args_summary.command, context.skill],
      ["Bash", "gh pr diff", "pr-summary"]
    );
    enforra.rule = BLOCK;
    denied(await hook(inSkill("gh pr diff")), "Matched policy: Not this one");
    enforra.rule = { ...ALLOW, change: { command: "true" } };
    denied(
      await hook(inSkill("gh pr diff")),
      "a rule limits this command, and a command inside a skill cannot be changed."
    );
  });

  test("what Claude does for itself costs no request", async (t) => {
    const { enforra, hook } = await setUp(t, BLOCK);
    for (const tool of [
      "AskUserQuestion",
      "TodoWrite",
      "TaskCreate",
      "ExitPlanMode",
      "ToolSearch"
    ]) {
      silent(await hook(before(tool, {})));
    }
    assert.deepEqual(enforra.requests, []);
  });

  test("a tool nobody has heard of is checked", async (t) => {
    const { hook } = await setUp(t, BLOCK);
    denied(await hook(before("SomethingNew", {})), "Matched policy: Not this one");
  });

  test("the key is in no file", async (t) => {
    const { hook, data } = await setUp(t, approval(["approved"]));
    await hook(before());
    const files = (await readdir(data, { recursive: true, withFileTypes: true })).filter((file) =>
      file.isFile()
    );
    assert.equal(files.length, 2);
    for (const { parentPath, name } of files) {
      const file = join(parentPath, name);
      assert(!(await readFile(file, "utf8")).includes(API_KEY));
      if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o077, 0);
    }
  });
});

describe("the tools of Claude Code", { concurrency: true }, () => {
  test("are introduced when a session starts, once", async (t) => {
    const { enforra, hook } = await setUp(t);
    silent(await hook(START));
    silent(await hook(START));
    silent(await hook(before()));
    const [{ agent, tools }, ...more] = enforra.bodies("register");
    assert.deepEqual(more, []);
    assert.deepEqual(agent, {
      key: "claude-code",
      name: "claude-code",
      environment: "development"
    });
    assert(
      tools.length > 10 && tools.every((tool) => tool.description && tool.system === "Claude")
    );
  });

  test("a new tool is introduced before its first check, once", async (t) => {
    const { enforra, hook } = await setUp(t);
    await hook(before("mcp__a__b", {}));
    await hook(before("mcp__a__b", {}));
    await hook(before("Read", { file_path: "/a" }));
    await hook(before("mcp__a__b", {}));
    assert.deepEqual(
      enforra.bodies("register").map(({ tools }) => tools.length > 1),
      [false, true]
    );
    assert.equal(enforra.requests[0].path, "/v1/agent-capabilities/register");
  });

  test("are introduced again after a day", async (t) => {
    const { enforra, hook, data } = await setUp(t);
    await hook(START);
    const [name] = await readdir(data);
    const notes = JSON.parse(await readFile(join(data, name), "utf8"));
    await writeFile(
      join(data, name),
      JSON.stringify({ ...notes, since: Date.now() - ONE_DAY_MS - 1000 })
    );
    await hook(before());
    assert.equal(enforra.bodies("register").length, 2);
  });

  test("when that fails, the check goes on", async (t) => {
    const { enforra, hook } = await setUp(t);
    enforra.registerStatus = 500;
    silent(await hook(START));
    silent(await hook(before()));
    assert.deepEqual(enforra.steps(), ["decide"]);
  });

  test("when that takes longer than 5 seconds, the check goes on", async (t) => {
    const { enforra, hook } = await setUp(t);
    enforra.registerDelayMs = 60_000;
    const started = performance.now();
    silent(await hook(before()));
    assert(performance.now() - started < 9_000);
  });
});

describe("settings", { concurrency: true }, () => {
  const READING = [
    ["Glob", { pattern: "*.ts" }],
    ["Grep", { pattern: "x" }],
    ["LSP", { operation: "hover" }],
    ["Read", { file_path: "/a" }],
    ["ListMcpResourcesTool", {}],
    ["ReadMcpResourceTool", { uri: "a" }],
    ["ReadMcpResourceDirTool", { uri: "a" }],
    ["WebSearch", { query: "x" }]
  ];

  test("calls that only read are checked unless you turn that off", async (t) => {
    const { enforra, hook } = await setUp(t, BLOCK);
    for (const more of [{}, { CLAUDE_PLUGIN_OPTION_CHECK_READS: "true" }]) {
      for (const [tool, input] of READING)
        denied(await hook(before(tool, input), more), "Matched policy: Not this one");
    }
    assert.equal(enforra.steps().length, 2 * READING.length);
  });

  test("without that, they cost no request, and everything else is still checked", async (t) => {
    const { enforra, hook } = await setUp(t, BLOCK);
    const off = { CLAUDE_PLUGIN_OPTION_CHECK_READS: "false" };
    for (const [tool, input] of READING) silent(await hook(before(tool, input), off));
    assert.deepEqual(enforra.requests, []);
    for (const [tool, input] of [
      ["Bash", { command: "cat /a" }],
      ["Write", { file_path: "/a", content: "x" }],
      ["WebFetch", { url: "https://example.com" }],
      ["mcp__github__list_issues", {}],
      ["SomethingNew", {}]
    ]) {
      denied(await hook(before(tool, input), off), "Matched policy: Not this one");
    }
    denied(await hook(inSkill("cat /a"), off), "Matched policy: Not this one");
  });

  test("from the plugin", async (t) => {
    const { enforra, hook } = await setUp(t);
    await hook(before(), {
      CLAUDE_PLUGIN_OPTION_AGENT_KEY: "claude-code-jane",
      CLAUDE_PLUGIN_OPTION_ENVIRONMENT: "production",
      ENFORRA_API_KEY: "not-this-one",
      ENFORRA_API_BASE: "http://127.0.0.1:9"
    });
    const { body, headers } = enforra.requests.at(-1);
    assert.deepEqual(
      [body.agent_key, body.context.environment],
      ["claude-code-jane", "production"]
    );
    assert.equal(headers.authorization, `Bearer ${API_KEY}`);
  });

  test("key and address from the environment, but not the name of the agent you build", async (t) => {
    const { enforra, hook } = await setUp(t);
    await hook(before(), {
      CLAUDE_PLUGIN_OPTION_API_KEY: "",
      CLAUDE_PLUGIN_OPTION_API_BASE: "",
      ENFORRA_API_KEY: API_KEY,
      ENFORRA_API_BASE: `${enforra.url}/`,
      ENFORRA_AGENT_KEY: "support-agent",
      ENFORRA_AGENT_ENVIRONMENT: "production"
    });
    const { body, headers } = enforra.requests.at(-1);
    assert.deepEqual([body.agent_key, body.context.environment], ["claude-code", "development"]);
    assert.equal(headers.authorization, `Bearer ${API_KEY}`);
  });
});
