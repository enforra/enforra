/** What Enforra learns about the scripts that a tool call starts, and that nobody can swap a script once it was checked. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { Blocked, Guard, type Args, type GuardOptions } from "../src/index.js";
import { ALLOW, approval, pause, type Rule } from "./fake-enforra.js";
import { at } from "./setup.js";

/** Read by the tests of the other plugins and of the server as well. */
const vectors = JSON.parse(
  readFileSync(new URL("../../test-vectors/scripts.json", import.meta.url), "utf8")
) as {
  files: Record<string, string>;
  calls: { command: string; files?: Record<string, string>; found?: string[] }[];
  fingerprints: {
    api_key: string;
    calls: { command: string; files: Record<string, string>; fingerprint: string }[];
  };
};
const NAMES = ["deletes_data", "reads_secrets", "uses_network", "hides_code", "not_read"];
const facts = (...found: string[]): Args =>
  Object.fromEntries(NAMES.map((name) => [name, found.includes(name)]));

async function write(folder: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), text, { mode: 0o755 });
  }
}

/** A folder with these files. */
async function project(t: TestContext, files: Record<string, string>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "enforra-project-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await write(folder, files);
  return folder;
}

const RAN = "it ran";
const run = (tool: string, args: Args, options: GuardOptions, context?: Args): Promise<string> =>
  new Guard({ agentKey: "support-agent", ...options }).run(tool, args, () => RAN, { context });

/** What the last request says about scripts, without the fingerprint. */
function said(): Args | undefined {
  const { script } = at.enforra.bodies("decide").at(-1)?.context as { script?: Args };
  if (!script) return undefined;
  const { fingerprint, ...rest } = script;
  assert.match(String(fingerprint), /^[0-9a-f]{16}$/u);
  return rest;
}

test("the vectors", async (t) => {
  const commandFolder = await project(t, vectors.files);
  for (const { command, files = {}, found } of vectors.calls) {
    await write(commandFolder, files);
    await run("shell", { command }, { commandFolder });
    assert.deepEqual(
      said(),
      found && facts(...found),
      [command, ...Object.values(files)].join("\n")
    );
  }
});

test("the same fingerprint as from our other packages, in every folder", async (t) => {
  const { api_key: apiKey, calls } = vectors.fingerprints;
  const commandFolder = await project(t, {});
  for (const { command, files, fingerprint } of calls) {
    await write(commandFolder, files);
    await run("shell", { command }, { commandFolder, apiKey });
    const { script } = at.enforra.bodies("decide").at(-1)?.context as { script: Args };
    assert.equal(script.fingerprint, fingerprint, command);
  }
});

test("the ways in which tools get their commands", async (t) => {
  const cleanup = 'import shutil\nshutil.rmtree("/data")\n';
  const commandFolder = await project(t, {
    "cleanup.py": cleanup,
    "fine.py": "print(1)\n",
    "app/only here.py": cleanup,
    "clean.ps1": "Remove-Item C:\\data\n"
  });
  const command = "python3 cleanup.py";
  const calls: [string, Args][] = [
    ["shell", { command }],
    ["anything", { cmd: command }],
    ["anything", { shell_command: command, timeout: 5 }],
    ["anything", { bashCommand: command }],
    ["terminal", { commands: ["ls", command] }],
    ["terminal", { commands: [["ls"], ["python3", "cleanup.py"]] }],
    ["exec", { command: ["python3", "cleanup.py"] }],
    ["exec", { command: ["bash", "-lc", command] }],
    ["exec", { command: [command] }],
    ["exec", { command: "python3", args: ["cleanup.py"] }],
    ["anything", { steps: [{ command: "ls" }, { command }] }],
    ["anything", { action: { type: "exec", command: ["python3", "cleanup.py"] } }],
    ["shell", { command: 'python3 "only here.py"', cwd: "app" }],
    [
      "shell",
      { command: ["python3", "only here.py"], working_directory: join(commandFolder, "app") }
    ],
    ["run_bash", { input: command }], // LangChain calls the argument of a tool that has only one "input"
    ["BashTool", { script: command }],
    ["shell", { __arg1: command }],
    ["powershell", { command: ".\\clean.ps1" }],
    ["powershell", { command: ["python3", "cleanup.py"] }],
    ["powershell", { commands: [["python3", "cleanup.py"], ["ls"]] }],
    ["powershell", { script: ".\\clean.ps1" }],
    ["PowerShell", { command: "$x = & .\\clean.ps1" }]
  ];
  for (const [tool, args] of calls) {
    await run(tool, args, { commandFolder });
    assert.deepEqual(said(), facts("deletes_data"), JSON.stringify([tool, args]));
  }
  for (const [tool, args] of [
    ["shell", { command: "python3 fine.py" }],
    ["shell", { command: "python3 fine.py", hint: command }]
  ] as [string, Args][]) {
    await run(tool, args, { commandFolder });
    assert.deepEqual(said(), facts(), JSON.stringify([tool, args]));
  }
});

test("what is not looked into", async (t) => {
  const commandFolder = await project(t, {
    "cleanup.py": 'import shutil\nshutil.rmtree("/data")\n'
  });
  const command = "python3 cleanup.py";
  await run("shell", { command }, {}); // nobody said where the commands run
  assert.equal(said(), undefined);
  for (const [tool, args] of [
    ["shell", { command: "npm test" }],
    ["search", { input: `what does ${command} do? it's odd` }],
    ["read_file", { path: "cleanup.py" }],
    ["send_email", { body: command }],
    ["shell", { command: 7, args: ["cleanup.py"] }],
    ["shell", { command: [] }]
  ] as [string, Args][]) {
    await run(tool, args, { commandFolder });
    assert.equal(said(), undefined, JSON.stringify([tool, args]));
  }
});

test("a script that is not there, and a folder on the network that nobody looks at", async (t) => {
  const commandFolder = await project(t, {});
  for (const args of [
    { command: "python3 missing.py" },
    { command: "python3 x.py", cwd: "//server.example/share" },
    { command: "python3 x.py", cwd: "\\\\server.example\\share" }
  ]) {
    await run("shell", args, { commandFolder });
    assert.deepEqual(said(), facts("not_read"), JSON.stringify(args));
  }
});

test("no line of a script is sent, also when the command itself stays here", async (t) => {
  const commandFolder = await project(t, {
    "x.py": 'MARKER = "not for anybody"\nimport shutil\nshutil.rmtree("/data")\n'
  });
  await run("shell", { command: "python3 x.py" }, { commandFolder });
  await run("shell", { command: "python3 x.py" }, { commandFolder, hide: ["command"] });
  assert.deepEqual(said(), facts("deletes_data"));
  assert.doesNotMatch(JSON.stringify(at.enforra.requests) + at.printed.join(), /MARKER|rmtree/u);
});

test("what the developer says about scripts stays", async (t) => {
  const commandFolder = await project(t, { "x.py": "print(1)\n" });
  await run(
    "shell",
    { command: "python3 x.py" },
    { commandFolder },
    { script: { owner: "jane", uses_network: true } }
  );
  assert.deepEqual(said(), { owner: "jane", ...facts("uses_network") });
  await run("shell", { command: "python3 x.py" }, { commandFolder }, { script: "nightly" });
  assert.deepEqual(said(), facts());
});

const CHANGED =
  "Blocked by Enforra: the script changed after it was checked, so the call did not run. Run it again to check the new one.";

test("after a yes, only the same script runs", async (t) => {
  /** Changes the file while Enforra is asked for the answer of a person. */
  const approveAnd = async (
    change: (folder: string) => Promise<void>,
    options: GuardOptions = {}
  ): Promise<unknown> => {
    const commandFolder = await project(t, { "x.sh": "python3 y.py\n", "y.py": "print(1)\n" });
    at.enforra.requests = [];
    at.enforra.rules.shell = approval(["pending", "pending", "approved"]);
    Guard.pollMs = 100;
    const answer = run("shell", { command: "bash x.sh" }, { commandFolder, ...options }).catch(
      (error: unknown) => error
    );
    while (!at.enforra.steps().includes("status")) await pause(5);
    await change(commandFolder);
    return answer;
  };
  assert.equal(await approveAnd(async () => undefined), RAN);
  assert.deepEqual(
    at.enforra.bodies("result").map(({ status }) => status),
    ["executed"]
  );

  const swapped = await approveAnd((folder) => writeFile(join(folder, "y.py"), "print(2)\n"));
  assert(swapped instanceof Blocked);
  assert.equal(swapped.message, CHANGED);
  assert.deepEqual(
    at.enforra.bodies("result").map(({ status, error_message }) => [status, error_message]),
    [["failed", "ScriptChanged"]]
  );
});

test("a run that is cancelled while the script is read once more never runs the tool", async (t) => {
  const commandFolder = await project(t, { "x.py": "print(1)\n" });
  const controller = new AbortController();
  const { signal } = controller;
  const stopWhenAborted = signal.throwIfAborted.bind(signal);
  signal.throwIfAborted = (): void => {
    stopWhenAborted();
    setImmediate(() => controller.abort());
  };
  let hasRun = false;
  const call = new Guard({ agentKey: "a", commandFolder }).run(
    "shell",
    { command: "python3 x.py" },
    () => {
      hasRun = true;
    },
    { signal }
  );
  await assert.rejects(call, { name: "AbortError" });
  assert.equal(hasRun, false);
});

test("another script does not run either when no person was asked, except in a project that only watches", async (t) => {
  const commandFolder = await project(t, { "x.py": "print(1)\n" });
  const call = (): Promise<unknown> => run("shell", { command: "python3 x.py" }, { commandFolder });
  /** The file changes while Enforra decides. */
  const swapping = (more: Partial<Rule> = {}): Rule => ({
    ...ALLOW,
    ...more,
    effectiveArgs: (sent: Args) => {
      writeFileSync(join(commandFolder, "x.py"), `print(${at.enforra.requests.length + 1})\n`);
      return sent;
    }
  });
  at.enforra.rules.shell = swapping();
  await assert.rejects(call(), { name: "ScriptChanged", message: CHANGED });
  assert.deepEqual(at.enforra.bodies("result"), []);
  at.enforra.rules.shell = swapping({ enforcementMode: "observe" });
  assert.equal(await call(), RAN);
  at.enforra.rules.shell = ALLOW;
  assert.equal(await call(), RAN);
});
