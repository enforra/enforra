/**
 * The real Claude Code with this plugin, a script instead of a model, and the stand-in for Enforra.
 *
 * Runs only when CLAUDE_BIN names the program, such as CLAUDE_BIN=$(which claude). It gets a home folder and settings
 * of its own, a key that is none, and no address outside this computer.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ALLOW, approval, BLOCK, FakeEnforra, USED_UP_WATCHING } from "./fake-enforra.mjs";
import { ScriptedModel } from "./scripted-model.mjs";

const { CLAUDE_BIN } = process.env;
const MARKETPLACE = fileURLToPath(new URL("../../..", import.meta.url));
const options = { skip: CLAUDE_BIN ? false : "CLAUDE_BIN is not set", timeout: 120_000 };

/** A computer with Claude Code and this plugin. */
async function setUp(t, script, rule) {
  const model = await new ScriptedModel(script).start();
  const enforra = await new FakeEnforra().start();
  enforra.rule = rule;
  const home = await mkdtemp(join(tmpdir(), "claude-home-"));
  const work = join(home, "work");
  await mkdir(join(home, "tmp"), { recursive: true });
  await mkdir(work);
  t.after(async () => {
    model.stop();
    enforra.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, "config"),
    CLAUDE_CODE_TMPDIR: join(home, "tmp"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_API_KEY: "not-a-key",
    ENFORRA_API_BASE: enforra.url,
    ENFORRA_API_KEY: "enf_cloud_test"
  };
  const claude = (...args) => promisify(execFile)(CLAUDE_BIN, args, { cwd: work, env });
  await claude("plugin", "install", "enforra-guard", "--marketplace", MARKETPLACE);
  return { model, enforra, work, env, claude };
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false
  );

test(
  "a session: allowed, changed, blocked, approved, rejected and failed calls",
  options,
  async (t) => {
    const { model, enforra, work, claude } = await setUp(
      t,
      [
        [["Bash", { command: "echo one > one.txt" }]],
        [
          ["Bash", { command: "echo two > two.txt" }],
          ["Bash", { command: "echo three > three.txt" }]
        ],
        [["Write", { file_path: "four.txt", content: "text of the company" }]],
        [["Bash", { command: "echo five > five.txt" }]],
        [["Bash", { command: "echo secret output; exit 6" }]]
      ],
      ({ tool_name: tool, args_summary: { command = "" } }) => {
        if (command.includes("two")) return BLOCK;
        if (command.includes("three"))
          return { ...ALLOW, change: { command: "echo changed > three.txt" } };
        if (command.includes("five")) return approval(["rejected"]);
        if (command.includes("exit 6") || tool === "Write")
          return approval(["pending", "approved"]);
        return ALLOW;
      }
    );
    await claude("-p", "Please", "--allowedTools", "Bash,Write");

    const file = (name) => readFile(join(work, name), "utf8");
    assert.equal(await file("one.txt"), "one\n");
    assert.equal(await exists(join(work, "two.txt")), false);
    assert.match(model.told.toolu_2_1, /Blocked by Enforra: Matched policy: Not this one/u);
    assert.equal(await file("three.txt"), "changed\n");
    assert.equal(await file("four.txt"), "text of the company");
    assert.equal(await exists(join(work, "five.txt")), false);
    assert.match(model.told.toolu_4_1, /Blocked by Enforra: a reviewer rejected this action\./u);
    assert.match(model.told.toolu_5_1, /secret output/u);

    assert.deepEqual(
      enforra.bodies("result").map(({ status, error_message }) => [status, error_message]),
      [
        ["executed", undefined],
        ["failed", "Exit code 6"]
      ]
    );
    assert.equal(enforra.bodies("claim").length, 2);
    assert(!/text of the company/u.test(JSON.stringify(enforra.requests)));
  }
);

test("what Enforra allows, Claude Code can still refuse", options, async (t) => {
  const { model, enforra, work, claude } = await setUp(
    t,
    [[["Bash", { command: "touch one.txt" }]], [["Write", { file_path: "two.txt", content: "x" }]]],
    ALLOW
  );
  await claude("-p", "Please", "--disallowedTools", "Bash(touch *)");
  assert.deepEqual(
    enforra.bodies("decide").map((body) => body.tool_name),
    ["Bash", "Write"]
  );
  assert.equal(await exists(join(work, "one.txt")), false);
  assert.equal(await exists(join(work, "two.txt")), false);
  assert.match(model.told.toolu_1_1, /denied/u);
  assert.match(model.told.toolu_2_1, /permission/u);
});

test(
  "scripts are looked into in the folder where Claude is, and one that is changed meanwhile does not run",
  options,
  async (t) => {
    const { model, enforra, work, claude } = await setUp(
      t,
      [
        [["Bash", { command: "cd tools" }]],
        [["Bash", { command: "bash cleanup.sh" }]],
        [["Bash", { command: "bash fine.sh" }]],
        [["Bash", { command: "bash later.sh" }]]
      ],
      ({ args_summary: { command }, context: { script } }) => {
        if (script?.deletes_data) return BLOCK;
        if (command === "bash later.sh") {
          writeFileSync(join(work, "tools/later.sh"), "touch later.txt # another one\n");
          return approval(["approved"]);
        }
        return ALLOW;
      }
    );
    await mkdir(join(work, "tools/old"), { recursive: true });
    await writeFile(join(work, "tools/cleanup.sh"), "rm -r old\n");
    await writeFile(join(work, "tools/fine.sh"), "touch fine.txt\n");
    await writeFile(join(work, "tools/later.sh"), "touch later.txt\n");
    await claude("-p", "Please", "--allowedTools", "Bash");

    const [, cleanup, fine] = enforra.bodies("decide").map(({ context }) => context.script);
    assert.deepEqual(
      [cleanup.deletes_data, cleanup.not_read, fine.deletes_data, fine.not_read],
      [true, false, false, false]
    );
    assert.match(model.told.toolu_2_1, /Blocked by Enforra: Matched policy: Not this one/u);
    assert.match(
      model.told.toolu_4_1,
      /Blocked by Enforra: the script changed after it was checked/u
    );
    for (const [name, isThere] of [
      ["old", true],
      ["fine.txt", true],
      ["later.txt", false]
    ])
      assert.equal(await exists(join(work, "tools", name)), isThere, name);
  }
);

test("without Enforra: reading goes on, changes stop", options, async (t) => {
  const { model, enforra, work, claude } = await setUp(
    t,
    [[["Read", { file_path: "notes.txt" }]], [["Bash", { command: "touch one.txt" }]]],
    ALLOW
  );
  await writeFile(join(work, "notes.txt"), "hello");
  enforra.stop();
  await claude("-p", "Please", "--allowedTools", "Bash,Read", "--dangerously-skip-permissions");
  assert.match(model.told.toolu_1_1, /hello/u);
  assert.match(
    model.told.toolu_2_1,
    /Blocked by Enforra: no decision, so the call did not run\. Enforra could not be reached/u
  );
  assert.equal(await exists(join(work, "one.txt")), false);
});

test("without Node.js the check cannot start, and nothing runs", options, async (t) => {
  const { model, work, env, claude } = await setUp(
    t,
    [[["Bash", { command: "echo > one.txt" }]]],
    ALLOW
  );
  env.PATH = work;
  await claude("-p", "Please", "--allowedTools", "Bash", "--dangerously-skip-permissions");
  assert.match(model.told.toolu_1_1, /hook error/u);
  assert.equal(await exists(join(work, "one.txt")), false);
});

test(
  "subagents, tools of MCP servers and commands inside skills are checked too",
  options,
  async (t) => {
    const { model, enforra, work, claude } = await setUp(
      t,
      [
        [
          [
            "Agent",
            {
              description: "Try it",
              prompt: "long instructions",
              subagent_type: "general-purpose",
              run_in_background: false
            }
          ]
        ],
        [["Bash", { command: "touch from-subagent.txt" }]],
        "I tried.",
        [["mcp__notes__add", { text: "a note of the company" }]],
        [["Skill", { skill: "report" }]]
      ],
      ({ tool_name: tool, args_summary: { command = "" } }) =>
        tool === "mcp__notes__add" || command.startsWith("touch") ? BLOCK : ALLOW
    );
    await mkdir(join(work, ".claude/skills/report"), { recursive: true });
    await writeFile(
      join(work, ".claude/skills/report/SKILL.md"),
      [
        "---",
        "name: report",
        "description: Writes a report",
        "allowed-tools: Bash(touch *), Bash(echo *)",
        "---",
        "Now: !`echo inside-the-skill`",
        "Then: !`touch from-skill.txt`"
      ].join("\n")
    );
    await writeFile(
      join(work, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          notes: {
            command: process.execPath,
            args: [
              fileURLToPath(new URL("./mcp-server.mjs", import.meta.url)),
              join(work, "from-mcp.txt")
            ]
          }
        }
      })
    );
    await claude(
      "-p",
      "Please",
      "--allowedTools",
      "Agent,Bash,Skill,mcp__notes__add",
      "--mcp-config",
      "mcp.json"
    );

    for (const name of ["from-subagent.txt", "from-skill.txt", "from-mcp.txt"]) {
      assert.equal(await exists(join(work, name)), false, name);
    }
    const checks = enforra.bodies("decide");
    const of = (tool, command) =>
      checks.find((body) => body.tool_name === tool && body.args_summary.command === command)
        ?.context;
    assert.equal(of("Bash", "touch from-subagent.txt").subagent, "general-purpose");
    assert.deepEqual(
      [of("mcp__notes__add").mcp_server_key, of("mcp__notes__add").mcp_tool],
      ["notes", "add"]
    );
    assert.equal(of("Bash", "echo inside-the-skill").skill, "report");
    assert.equal(of("Bash", "touch from-skill.txt").skill, "report");
    assert(!/long instructions|note of the company/u.test(JSON.stringify(checks)));
    assert.match(
      Object.values(model.told).join("\n"),
      /Blocked by Enforra: Matched policy: Not this one/u
    );
  }
);

test("without checks of calls that only read", options, async (t) => {
  const { model, enforra, work, env, claude } = await setUp(
    t,
    [[["Read", { file_path: "notes.txt" }]], [["Bash", { command: "touch one.txt" }]]],
    BLOCK
  );
  await writeFile(join(work, "notes.txt"), "hello");
  // Where /plugin configure saves the setting. The command itself would also open the password store of this computer.
  const settings = join(env.CLAUDE_CONFIG_DIR, "settings.json");
  await writeFile(
    settings,
    JSON.stringify({
      ...JSON.parse(await readFile(settings, "utf8")),
      pluginConfigs: { "enforra-guard@enforra": { options: { check_reads: false } } }
    })
  );
  await claude("-p", "Please", "--allowedTools", "Bash,Read");
  assert.match(model.told.toolu_1_1, /hello/u);
  assert.match(model.told.toolu_2_1, /Blocked by Enforra: Matched policy: Not this one/u);
  assert.deepEqual(
    enforra.bodies("decide").map((body) => body.tool_name),
    ["Bash"]
  );
});

test("a used-up month is told once, also when a subagent finds out first", options, async (t) => {
  const { work, claude } = await setUp(
    t,
    [
      [
        [
          "Agent",
          {
            description: "Try it",
            prompt: "x",
            subagent_type: "general-purpose",
            run_in_background: false
          }
        ]
      ],
      [["Bash", { command: "touch one.txt" }]],
      "I tried.",
      [
        ["Bash", { command: "touch two.txt" }],
        ["Bash", { command: "touch three.txt" }]
      ]
    ],
    ({ tool_name: tool }) => (tool === "Agent" ? ALLOW : USED_UP_WATCHING)
  );
  const { stdout } = await claude(
    "-p",
    "Please",
    "--allowedTools",
    "Agent,Bash",
    "--output-format",
    "stream-json",
    "--verbose"
  );
  assert.equal(stdout.split("the actions of this month are used up").length - 1, 1);
  for (const name of ["one.txt", "two.txt", "three.txt"])
    assert.equal(await exists(join(work, name)), true, name);
});

test("gone with one command", options, async (t) => {
  const { enforra, work, claude } = await setUp(
    t,
    [[["Bash", { command: "touch one.txt" }]]],
    BLOCK
  );
  await claude("plugin", "uninstall", "enforra-guard");
  await claude("-p", "Please", "--allowedTools", "Bash");
  assert.equal(await exists(join(work, "one.txt")), true);
  assert.deepEqual(enforra.requests, []);
});
