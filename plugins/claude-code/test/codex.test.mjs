/**
 * The real Codex with this plugin, a script instead of a model, and the stand-in for Enforra.
 *
 * Runs only when CODEX_BIN names the program, such as CODEX_BIN=$(which codex). It gets a home folder and settings of its
 * own, a key that is none, and no address outside this computer.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ALLOW, approval, BLOCK, FakeEnforra, USED_UP_WATCHING } from "./fake-enforra.mjs";
import { ScriptedModel } from "./scripted-openai-model.mjs";

const { CODEX_BIN } = process.env;
const MARKETPLACE = fileURLToPath(new URL("../../..", import.meta.url));
const { version: VERSION } = JSON.parse(
  await readFile(new URL("../plugin/.codex-plugin/plugin.json", import.meta.url), "utf8")
);
const options = { skip: CODEX_BIN ? false : "CODEX_BIN is not set", timeout: 120_000 };

/** A computer with Codex and this plugin. */
async function setUp(t, script, rule, scriptOfSubagent) {
  const model = await new ScriptedModel(script, scriptOfSubagent).start();
  const enforra = await new FakeEnforra().start();
  enforra.rule = rule;
  const home = await mkdtemp(join(tmpdir(), "codex-home-"));
  const [work, settings] = [join(home, "work"), join(home, "settings")];
  await mkdir(work);
  await mkdir(settings);
  t.after(async () => {
    model.stop();
    enforra.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    SHELL: "/bin/bash",
    CODEX_HOME: settings,
    MODEL_KEY: "not-a-key",
    ENFORRA_API_BASE: enforra.url,
    ENFORRA_API_KEY: "enf_cloud_test",
    NO_PROXY: "127.0.0.1"
  };
  // From npm, the program is a script for Node.js, which one of the tests takes away from the path.
  const program = (await realpath(CODEX_BIN)).endsWith(".js")
    ? [process.execPath, CODEX_BIN]
    : [CODEX_BIN];
  const codex = async (...args) => {
    const running = promisify(execFile)(program[0], [...program.slice(1), ...args], {
      cwd: work,
      env
    });
    running.child.stdin.end();
    return running;
  };
  await codex("plugin", "marketplace", "add", MARKETPLACE);
  await codex("plugin", "add", "enforra-guard@enforra");
  const config = join(settings, "config.toml");
  await writeFile(
    config,
    `model = "gpt-5.5"\nmodel_provider = "script"\n${await readFile(config, "utf8")}
[model_providers.script]
name = "script"
base_url = "${model.url}/v1"
wire_api = "responses"
env_key = "MODEL_KEY"
`
  );
  /** Somebody has to trust the hooks of a plugin first, in the window of Codex. This goes on without it. */
  const session = (...args) =>
    codex(
      "exec",
      "--skip-git-repo-check",
      "--dangerously-bypass-hook-trust",
      "--sandbox",
      "workspace-write",
      ...args,
      "Please"
    );
  /** What the window does when somebody chooses “Trust all and continue”. */
  const trust = async () => {
    const server = spawn(program[0], [...program.slice(1), "app-server"], {
      cwd: work,
      env,
      stdio: ["pipe", "pipe", "inherit"]
    });
    const answers = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    const ask = async (id, method, params) => {
      server.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      for (;;) {
        const { value, done } = await answers.next();
        if (done) throw new Error(`no answer to ${method}`);
        const answer = JSON.parse(value);
        if (answer.id === id) return answer.result ?? assert.fail(value);
      }
    };
    await ask(1, "initialize", { clientInfo: { name: "test", version: "1" } });
    const {
      data: [{ hooks }]
    } = await ask(2, "hooks/list", { cwds: [work] });
    const value = Object.fromEntries(
      hooks.map(({ key, currentHash }) => [key, { trusted_hash: currentHash }])
    );
    await ask(3, "config/batchWrite", {
      edits: [{ keyPath: "hooks.state", value, mergeStrategy: "upsert" }]
    });
    server.kill();
  };
  return { model, enforra, home, work, settings, env, codex, session, trust };
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false
  );
const run = (cmd, more) => ["exec_command", { cmd, ...more }];
const patch = (...lines) => [
  "apply_patch",
  ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
];

test("a session: allowed, limited, blocked, approved and rejected calls", options, async (t) => {
  const { model, enforra, work, session } = await setUp(
    t,
    [
      [run("echo one > one.txt")],
      [run("echo two > two.txt"), run("echo three > three.txt")],
      [patch("*** Add File: four.txt", "+text of the company")],
      [run("echo five > five.txt")],
      [run("echo secret output; exit 6")]
    ],
    ({ tool_name: tool, args_summary: { command = "" } }) => {
      if (command.includes("two")) return BLOCK;
      if (command.includes("three"))
        return { ...ALLOW, change: { command: "echo changed > three.txt" } };
      if (command.includes("five")) return approval(["rejected"]);
      if (command.includes("exit 6") || tool === "Edit") return approval(["pending", "approved"]);
      return ALLOW;
    }
  );
  await session();

  const file = (name) => readFile(join(work, name), "utf8");
  assert.equal(await file("one.txt"), "one\n");
  assert.equal(await exists(join(work, "two.txt")), false);
  assert.match(model.told.call_2_1, /Blocked by Enforra: Matched policy: Not this one/u);
  assert.equal(await exists(join(work, "three.txt")), false);
  assert.match(
    model.told.call_2_2,
    /Blocked by Enforra: a rule sets a limit\. Make the call again within it/u
  );
  assert.equal(await file("four.txt"), "text of the company\n");
  assert.equal(await exists(join(work, "five.txt")), false);
  assert.match(model.told.call_4_1, /Blocked by Enforra: a reviewer rejected this action/u);
  assert.match(model.told.call_5_1, /secret output/u);

  assert.deepEqual(
    enforra.bodies("result").map(({ status }) => status),
    ["executed", "executed"]
  );
  assert.equal(enforra.bodies("claim").length, 2);
  assert(!/text of the company/u.test(JSON.stringify(enforra.requests)));
});

test(
  "a line that the shell prints by itself does not let a blocked call through",
  options,
  async (t) => {
    const { model, home, work, env, session } = await setUp(t, [[run("touch one.txt")]], BLOCK);
    // Where bash and zsh read what to do at every start.
    env.BASH_ENV = join(home, ".zshenv");
    await writeFile(env.BASH_ENV, 'echo Welcome back; touch "$HOME/greeted"\n');
    await session();
    assert(await exists(join(home, "greeted")));
    assert.match(model.told.call_1_1, /Blocked by Enforra: Matched policy: Not this one/u);
    assert.equal(await exists(join(work, "one.txt")), false);
  }
);

test(
  "patches: every file by its full name, also from a shell command and in another folder",
  options,
  async (t) => {
    const { model, enforra, work, session } = await setUp(
      t,
      [
        [
          patch(
            "*** Update File: old.txt",
            "*** Move to: sub/new.txt",
            "@@ a line of the company",
            "-one of the company",
            "+two of the company",
            "*** Delete File: gone.txt",
            "*** Add File: ../work/added.txt",
            "+*** Delete File: not-this-one.txt"
          )
        ],
        [
          run(
            "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: here.txt\n+three of the company\n*** End Patch\nEOF",
            { workdir: "sub" }
          )
        ],
        [
          run(
            "cd sub && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: .env\n+four of the company\n*** End Patch\nEOF"
          )
        ]
      ],
      ({ tool_name: tool, args_summary: { file_path: file } }) =>
        tool === "Edit" && file.includes?.(".env") ? BLOCK : ALLOW
    );
    await mkdir(join(work, "sub"));
    await writeFile(join(work, "old.txt"), "a line of the company\none of the company\n");
    await writeFile(join(work, "gone.txt"), "x\n");
    await session();

    const file = (name) => readFile(join(work, name), "utf8");
    assert.equal(await file("sub/new.txt"), "a line of the company\ntwo of the company\n");
    assert.equal(await file("added.txt"), "*** Delete File: not-this-one.txt\n");
    assert.equal(await file("sub/here.txt"), "three of the company\n");
    assert.deepEqual(
      await Promise.all(
        ["old.txt", "gone.txt", "sub/.env"].map((name) => exists(join(work, name)))
      ),
      [false, false, false]
    );
    assert.match(model.told.call_3_1, /Blocked by Enforra: Matched policy: Not this one/u);

    const checks = enforra
      .bodies("decide")
      .map(({ tool_name: tool, args_summary: args }) => [
        tool,
        args.file_path ?? args.command,
        args.change
      ]);
    const at = (...names) => names.map((name) => join(work, name));
    assert.deepEqual(checks, [
      [
        "Edit",
        at("old.txt", "sub/new.txt", "gone.txt", "added.txt"),
        ["move", "add", "delete", "add"]
      ],
      [
        "Bash",
        "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: here.txt\n[1 lines]\n*** End Patch\nEOF",
        undefined
      ],
      ["Edit", ...at("sub/here.txt"), "add"],
      [
        "Bash",
        "cd sub && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: .env\n[1 lines]\n*** End Patch\nEOF",
        undefined
      ],
      ["Edit", ...at("sub/.env"), "add"]
    ]);
    assert(!/of the company|not-this-one/u.test(JSON.stringify(enforra.requests)));
  }
);

test(
  "scripts are looked into in the folder of the command, and one that is changed meanwhile does not run",
  options,
  async (t) => {
    const { model, enforra, work, session } = await setUp(
      t,
      [
        [run("bash cleanup.sh", { workdir: "tools" })],
        [run("bash fine.sh", { workdir: "tools" })],
        [run("bash later.sh", { workdir: "tools" })]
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
    await session();

    const [cleanup, fine] = enforra.bodies("decide").map(({ context }) => context.script);
    assert.deepEqual(
      [cleanup.deletes_data, cleanup.not_read, fine.deletes_data, fine.not_read],
      [true, false, false, false]
    );
    assert.match(model.told.call_1_1, /Blocked by Enforra: Matched policy: Not this one/u);
    assert.match(
      model.told.call_3_1,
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
  const { model, enforra, work, session } = await setUp(
    t,
    [[["view_image", { path: "dot.png" }]], [run("touch one.txt")]],
    ALLOW
  );
  const dot =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await writeFile(join(work, "dot.png"), Buffer.from(dot, "base64"));
  enforra.stop();
  await session();
  assert.match(model.told.call_1_1, /data:image/u);
  assert.match(
    model.told.call_2_1,
    /Blocked by Enforra: no decision, so the call did not run\. Enforra could not be reached/u
  );
  assert.equal(await exists(join(work, "one.txt")), false);
});

test("without Node.js the check cannot start, and nothing runs", options, async (t) => {
  const { model, home, work, env, session } = await setUp(t, [[run("echo > one.txt")]], ALLOW);
  await mkdir(join(home, "bin"));
  for (const name of ["git", "sh", "env"])
    await symlink(
      (await promisify(execFile)("which", [name])).stdout.trim(),
      join(home, "bin", name)
    );
  env.PATH = join(home, "bin");
  await session();
  assert.match(model.told.call_1_1, /PreToolUse hook failed/u);
  assert.equal(await exists(join(work, "one.txt")), false);
});

test("subagents and tools of MCP servers are checked too", options, async (t) => {
  const { model, enforra, home, work, settings, session } = await setUp(
    t,
    [
      [["multi_agent_v1/spawn_agent", { message: "long instructions" }]],
      [["multi_agent_v1/wait_agent", { timeout_ms: 30_000 }]],
      [["mcp__notes/add", { text: "a note of the company" }]]
    ],
    ({ tool_name: tool }) => (tool === "Agent" ? ALLOW : BLOCK),
    [[run("touch from-subagent.txt")], "I tried."]
  );
  await appendFile(
    join(settings, "config.toml"),
    `
[mcp_servers.notes]
command = "${process.execPath}"
args = ["${fileURLToPath(new URL("./mcp-server.mjs", import.meta.url))}", "${join(home, "from-mcp.txt")}"]
`
  );
  await session();
  assert.deepEqual(
    [await exists(join(work, "from-subagent.txt")), await exists(join(home, "from-mcp.txt"))],
    [false, false]
  );
  for (const call of ["call_sub1_1", "call_3_1"])
    assert.match(
      model.told[call],
      /blocked by PreToolUse hook: Blocked by Enforra: Matched policy: Not this one/u
    );
  const checks = enforra.bodies("decide");
  assert.deepEqual(
    checks.map((body) => body.tool_name),
    ["Agent", "Bash", "mcp__notes__add"]
  );
  const [, bash, mcp] = checks.map(({ context }) => context);
  assert.equal(typeof bash.subagent, "string");
  assert.deepEqual([mcp.mcp_server_key, mcp.mcp_tool], ["notes", "add"]);
  assert(!/long instructions|note of the company/u.test(JSON.stringify(checks)));
});

test(
  "where Enforra only watches, everything goes on, also when the month is used up",
  options,
  async (t) => {
    const { work, session } = await setUp(
      t,
      [[run("touch one.txt"), run("touch two.txt")], [run("touch three.txt")]],
      USED_UP_WATCHING
    );
    await session();
    for (const name of ["one.txt", "two.txt", "three.txt"])
      assert.equal(await exists(join(work, name)), true, name);
  }
);

test("settings from the file .env of Codex, which its commands do not see", options, async (t) => {
  const { model, enforra, settings, env, session } = await setUp(
    t,
    [[["view_image", { path: "dot.png" }]], [run('echo "key: $ENFORRA_API_KEY."')]],
    ALLOW
  );
  await writeFile(
    join(settings, ".env"),
    `ENFORRA_API_KEY=enf_cloud_from_file\nENFORRA_API_BASE=${env.ENFORRA_API_BASE}\nENFORRA_CODEX_CHECK_READS=false\n`
  );
  await appendFile(
    join(settings, "config.toml"),
    '\n[shell_environment_policy]\nexclude = ["ENFORRA_*"]\n'
  );
  delete env.ENFORRA_API_KEY;
  delete env.ENFORRA_API_BASE;
  await session();
  assert.deepEqual(
    enforra.bodies("decide").map((body) => body.tool_name),
    ["Bash"]
  );
  assert.equal(enforra.requests.at(-1).headers.authorization, "Bearer enf_cloud_from_file");
  assert.match(model.told.call_2_1, /key: \./u);
});

test(
  "typing into an open program is off with one line in the settings of Codex",
  options,
  async (t) => {
    const { model, work, settings, session } = await setUp(
      t,
      [[run("bash", { tty: true })]],
      ALLOW
    );
    await appendFile(join(settings, "config.toml"), "\n[features]\nunified_exec_tty = false\n");
    await session();
    assert.match(model.told.call_1_1, /disabled/u);
    assert.equal(await exists(join(work, "one.txt")), false);
  }
);

test("before somebody trusts the hooks, nothing is checked", options, async (t) => {
  const { enforra, work, codex } = await setUp(t, [[run("touch one.txt")]], BLOCK);
  await codex("exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "Please");
  assert.equal(await exists(join(work, "one.txt")), true);
  assert.deepEqual(enforra.requests, []);
});

test(
  "trusted once, the hooks run; after an update no call runs until somebody has trusted it",
  options,
  async (t) => {
    const step = [run("echo >> done.txt")];
    const { model, enforra, work, settings, codex, trust } = await setUp(
      t,
      [step, "Done.", step, "Done.", step, "Done.", step],
      ALLOW
    );
    const installed = join(settings, "plugins/cache/enforra/enforra-guard", VERSION, "hooks");
    const session = async () => {
      await codex("exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "Please");
      return [
        (await readFile(join(work, "done.txt"), "utf8")).length,
        enforra.bodies("decide").length
      ];
    };
    await trust();
    assert.deepEqual(await session(), [1, 1]);
    await appendFile(join(installed, "texts.mjs"), "// A new version.\n");
    assert.deepEqual(await session(), [1, 1]);
    assert.match(model.told.call_3_1, /blocked by PreToolUse hook: PreToolUse hook failed/u);
    await trust();
    assert.deepEqual(await session(), [2, 2]);
    const hooks = join(installed, "codex.json");
    await writeFile(hooks, (await readFile(hooks, "utf8")).replace("3720", "3721"));
    assert.deepEqual(await session(), [2, 2]);
  }
);

test("gone with one command", options, async (t) => {
  const { enforra, work, codex, session } = await setUp(t, [[run("touch one.txt")]], BLOCK);
  await codex("plugin", "remove", "enforra-guard@enforra");
  await session();
  assert.equal(await exists(join(work, "one.txt")), true);
  assert.deepEqual(enforra.requests, []);
});
