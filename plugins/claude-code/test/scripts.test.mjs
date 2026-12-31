/** What the hook says about the scripts that a command starts, and that a script cannot be swapped once it was checked. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { lookIntoScripts } from "../plugin/hooks/scripts.mjs";
import { ALLOW, approval } from "./fake-enforra.mjs";
import { before, denied, inSkill, setUp, silent } from "./hook.mjs";

/** Read by the tests of the server as well. */
const vectors = JSON.parse(
  readFileSync(new URL("../../test-vectors/scripts.json", import.meta.url), "utf8")
);
const NAMES = ["deletes_data", "reads_secrets", "uses_network", "hides_code", "not_read"];
const facts = (...found) => Object.fromEntries(NAMES.map((name) => [name, found.includes(name)]));

async function write(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), text, { mode: 0o755 });
  }
}

/** A folder with these files. */
async function project(t, files) {
  const folder = await mkdtemp(join(tmpdir(), "enforra-project-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await write(folder, files);
  return folder;
}

const look = async (folder, command, more) =>
  (await lookIntoScripts({ command, folder, ...more }))?.facts;

describe("the vectors", () => {
  let folder;
  test("files", async (t) => {
    folder = await project(t, vectors.files);
    for (const { command, files = {}, found } of vectors.calls) {
      await write(folder, files);
      assert.deepEqual(
        await look(folder, command),
        found && facts(...found),
        [command, ...Object.values(files)].join("\n")
      );
    }
  });
});

describe("what is read", { concurrency: true }, () => {
  test("a file that is no text, that is too large or that is no file", async (t) => {
    const folder = await project(t, {
      program: "\u0000ELF",
      "large.py": "print(1)\n",
      "fine.py": "print(1)\n"
    });
    await truncate(join(folder, "large.py"), 1_000_001);
    await symlink(join(folder, "fine.py"), join(folder, "link.py"));
    for (const command of ["./program", "python3 large.py", "python3 /dev/zero", "bash /dev/tty"])
      assert.deepEqual(await look(folder, command), facts("not_read"), command);
    assert.deepEqual(await look(folder, "python3 link.py"), facts());
  });

  test("two large scripts, and not a third one", async (t) => {
    const large = "print(1)\n".padEnd(900_000);
    const folder = await project(t, { "a.py": large, "b.py": large, "c.py": large });
    assert.deepEqual(await look(folder, "python3 a.py; python3 b.py"), facts());
    assert.deepEqual(
      await look(folder, "python3 a.py; python3 b.py; python3 c.py"),
      facts("not_read")
    );
  });

  test("a program with thousands of arguments", async (t) => {
    const folder = await project(t, {
      "x.py": `import subprocess\nsubprocess.run(['rm', '-rf', '/data'${", '/data/old'".repeat(1_000)}])\n`
    });
    assert.deepEqual(await look(folder, "python3 x.py"), facts("deletes_data"));
  });

  test("scripts that start each other come to an end, and too many of them are not read", async (t) => {
    const many = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`s${index}.sh`, `bash s${index + 1}.sh\n`])
    );
    const folder = await project(t, { ...many, "a.sh": "bash b.sh\n", "b.sh": "bash a.sh\n" });
    assert.deepEqual(await look(folder, "bash a.sh"), facts());
    assert.deepEqual(await look(folder, "bash s0.sh"), facts("not_read"));
  });

  test("files that import each other come to an end, and of very many the first ones are read", async (t) => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [
        `m${index}.py`,
        `import shutil\n\ndef f${index}():\n    shutil.rmtree('/data')\n`
      ])
    );
    const all = Object.keys(many).map((name) => name.slice(0, -3));
    const folder = await project(t, {
      ...many,
      "a.py": "import b\n",
      "b.py": "import a\n",
      "c.py": `import ${all.join(", ")}\nm1.f1()\n`,
      "d.py": `import ${all.join(", ")}\nm59.f59()\n`,
      "e.py": `import ${all.slice(0, 50).join(", ")}\n`
    });
    assert.deepEqual(await look(folder, "python3 a.py"), facts());
    assert.deepEqual(await look(folder, "python3 c.py"), facts("deletes_data", "not_read"));
    assert.deepEqual(
      await look(folder, "python3 d.py"),
      facts("not_read"),
      "nobody can say what the last ones do"
    );
    assert.deepEqual(await look(folder, "python3 e.py"), facts(), "fifty are read");
  });

  test("a file of the project that is imported and cannot be read", async (t) => {
    const folder = await project(t, {
      "a.py": "import large\n",
      "large.py": "",
      "b.py": "import program\n",
      "program.py": "\u0000"
    });
    await truncate(join(folder, "large.py"), 1_000_001);
    for (const name of ["a.py", "b.py"])
      assert.deepEqual(await look(folder, `python3 ${name}`), facts("not_read"), name);
  });

  test("a package.json that is too large, or that only bun can read", async (t) => {
    const scripts = { wipe: "echo 1" };
    const folder = await project(t, {
      "large/package.json": JSON.stringify({ scripts, more: " ".repeat(1_000_001) }),
      "comment/package.json": '{ /* ours */ "scripts": {} }'
    });
    assert.deepEqual(await look(folder, "cd large && npm run wipe"), facts("not_read"));
    assert.deepEqual(await look(folder, "cd comment && bun run wipe"), facts("not_read"));
    assert.equal(await look(folder, "cd comment && npm run wipe"), undefined); // npm stops there as well
  });

  test("PowerShell", async (t) => {
    const folder = await project(t, {
      "clean.ps1": "Remove-Item -Recurse C:\\data\n",
      "sub/fine.py": "print(1)\n"
    });
    const isPowerShell = true;
    for (const command of [
      ".\\clean.ps1",
      "& .\\clean.ps1",
      '& ".\\clean.ps1"',
      ". .\\clean.ps1",
      "pwsh -NoProfile -File .\\clean.ps1",
      "if ($?) { .\\clean.ps1 }",
      "$x = .\\clean.ps1",
      "$x=.\\clean.ps1",
      "$a = $b = .\\clean.ps1",
      '$out = "$(.\\clean.ps1)"',
      "$files | ForEach-Object { .\\clean.ps1 $_ }",
      "Set-Location sub; ..\\clean.ps1",
      'echo `"a`"; .\\clean.ps1'
    ])
      assert.deepEqual(
        await look(folder, command, { isPowerShell }),
        facts("deletes_data"),
        command
      );
    assert.deepEqual(await look(folder, "python sub\\fine.py", { isPowerShell }), facts());
    for (const command of ["& $x", ". $x", "$x = & $y", '"a'])
      assert.deepEqual(await look(folder, command, { isPowerShell }), facts("not_read"), command);
    // Values start nothing.
    for (const command of [
      "$x = 5",
      "$env:PORT='1'; npm test",
      '$x = ".\\clean.ps1"',
      "$x.Length -gt 1",
      '"text"',
      "[Environment]::CurrentDirectory",
      "if ($?) { ls }"
    ]) {
      assert.equal(await look(folder, command, { isPowerShell }), undefined, command);
    }
  });

  test("two programs can run one file, and each reads it in its own way", async (t) => {
    const folder = await project(t, { x: 'import shutil\nshutil.rmtree("/data")\n' });
    assert.deepEqual(await look(folder, "bash x"), facts());
    assert.deepEqual(await look(folder, "bash x; python3 x"), facts("deletes_data"));
  });

  test("nobody looks at a path on the network, because on Windows that alone tells a server who is asking", async (t) => {
    // Here, two slashes are as good as one. So whoever looked would find the script.
    const folder = await project(t, { "x.py": 'import shutil\nshutil.rmtree("/data")\n' });
    assert.deepEqual(await look(folder, `python3 ${folder}/x.py`), facts("deletes_data"));
    for (const command of [
      `python3 /${folder}/x.py`,
      `cd /${folder} && python3 x.py`,
      `cat /${folder}/x.py | python3`,
      `python3 < /${folder}/x.py`,
      `. /${folder}/x.py`,
      `/${folder}/x.py`,
      `bash -c 'python3 /${folder}/x.py'`,
      `BASH_ENV=/${folder}/x.py bash -c true`
    ])
      assert.deepEqual(await look(folder, command), facts("not_read"), command);
    for (const isPowerShell of [false, true]) {
      assert.deepEqual(
        await look(folder, "python3 '\\\\server.example\\share\\x.py'", { isPowerShell }),
        facts("not_read")
      );
    }
  });

  test("whatever goes wrong while it is read, the script counts as not read", async () => {
    assert.deepEqual(await lookIntoScripts({ command: "python3 x.py", folder: null }), {
      facts: facts("not_read"),
      seen: "failed"
    });
  });
});

/** So many milliseconds this program itself has worked. What else the computer does at the same time does not count. */
const worked = (start) => {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1_000;
};

// One after the other, because the work of a test that runs at the same time would count as well.
describe("how long it takes", () => {
  test("a long line of brackets, quotes or names takes no time", async (t) => {
    const folder = await project(t, {});
    for (const part of [
      "$(",
      "${",
      '"',
      "`",
      "a.",
      "x=1 ",
      'run(["',
      "rm(",
      "(",
      "$'",
      "$((",
      "$[",
      "((",
      "case a in ",
      "a|b) ",
      "trap 'a b' ",
      "find . -exec a \\; ",
      "x = mkdtemp(",
      "[",
      "[[ a || ",
      "{x}>",
      "x=(a) ",
      '<<E\n`\\"',
      "!(",
      "function f ",
      'run("""a',
      ").delete(",
      '"rm -rf ',
      "DELETE FROM "
    ]) {
      const text = part.repeat(100_000 / part.length);
      await writeFile(join(folder, "long.sh"), text);
      await writeFile(join(folder, "long.py"), text);
      const start = process.cpuUsage();
      for (const command of [text, "bash long.sh", "python3 long.py"]) await look(folder, command);
      assert.ok(worked(start) < 5_000, part);
    }
  });

  test("the same for scripts in other languages", async (t) => {
    const folder = await project(t, {});
    for (const [name, command, parts] of [
      [
        "x.sql",
        "psql -f x.sql",
        ["ALTER TABLE a ", "WITH x AS (DELETE FROM a ", "/*", "-- a\n", "DELETE a "]
      ],
      ["x.rs", "rust-script x.rs", ['Command::new("a").arg(', '"a" $1 ', '["a", ']],
      ["x.rb", "ruby x.rb", ['"rm " + a + ', "%x(", "eval a ", 'sh "a" ', '"#{`']],
      [
        "x.sh",
        "bash x.sh",
        ["cp ~/.ssh a\n", "set | curl\n", "source <(curl a)\n", "cat | bash\n"]
      ],
      [
        "x.py",
        "python3 x.py",
        [
          "import a\n",
          "from a import (",
          "from . import a, ",
          `run([spawn("a",[${'\\"'.repeat(1_980)}])\n`
        ]
      ],
      ["x.js", "node x.js", ["import ", "export x ", "import x from './x'\n"]]
    ]) {
      for (const part of parts) {
        await writeFile(join(folder, name), part.repeat(100_000 / part.length));
        const start = process.cpuUsage();
        assert.notEqual((await lookIntoScripts({ command, folder })).seen, "failed");
        assert.ok(worked(start) < 5_000, part);
      }
    }
  });

  test("the same for a large file with open quotes in many lists", async (t) => {
    const folder = await project(t, {
      "x.py": `run("a"${`, [[${"\\'".repeat(1_990)}]]`.repeat(30)})\n`.repeat(8)
    });
    const start = process.cpuUsage();
    assert.deepEqual(await look(folder, "python3 x.py"), facts());
    assert.ok(worked(start) < 5_000);
  });

  test("the same for a file that is imported, and for package.json", async (t) => {
    const folder = await project(t, { "x.py": "import y\ny.f0()\n", "x.js": "import './y.js';\n" });
    const many = (part, length = 500_000) => part.repeat(length / part.length);
    const lines = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, index) => [
        `a${index}`,
        `npm run a${index + 1} && npm run a${index + 2}`
      ])
    );
    for (const [command, name, text] of [
      [
        "python3 x.py",
        "y.py",
        Array.from({ length: 20_000 }, (_, index) => `def f${index}(): f${index + 1}()`)
          .reverse()
          .join("\n")
      ],
      ["python3 x.py", "y.py", many("@a\n")],
      ["node x.js", "y.js", many("const x = (a,\n")],
      ["node x.js", "y.js", `const x = ${many("(")}`],
      ["npm run a0", "package.json", JSON.stringify({ scripts: lines })],
      [`npm -C ${many("a/", 100_000)} run a0`, "package.json", "{}"],
      [`npm run a ${many("'$(a)' ", 100_000)}`, "package.json", '{"scripts":{"a":"echo"}}']
    ]) {
      await writeFile(join(folder, name), text);
      const start = process.cpuUsage();
      assert.notEqual((await lookIntoScripts({ command, folder }))?.seen, "failed");
      assert.ok(worked(start) < 5_000, `${command.slice(0, 20)}: ${text.slice(0, 20)}`);
    }
  });

  test("the same for many names many times, and for a long word in front of many lists", async (t) => {
    const folder = await project(t, {});
    const many = (part, length = 150_000) => part.repeat(length / part.length);
    for (const [command, text] of [
      ["ruby x", many("\n")],
      ["bash x", `${many("a")} ${many("x=(1) ")}`],
      ["bash x", `a $(${many("b;")}) ${many("x=(1) ")}`],
      ["bash x", `ls ${many("a ")}| xargs -I{} rm ${many("{} ", 450_000)}`],
      ["bash x", `find . ${many("-name a ", 300_000)}| xargs rm`],
      ["bash x", `find ${many("dist ", 240_000)}${many("-exec rm {} + ", 240_000)}`],
      ["bash x", `ls ${many("a ")}| xargs -I{} sh -c 'cat ${many("x{} ")}'`],
      ["bash x", `rm dist/${many("a")}{${many(",")}}`],
      ["bash x", `rm {${many("a,", 300_000)}`],
      ["bash x", `env | grep ${many("[", 300_000)}`],
      ["bash x", `env | awk '${many("-F=", 300_000)}'`],
      ["bash x", `while read ${many("a ")}; do :; done < <(find ${many("dist ")})`],
      ["bash x", `cd ~/.ssh; wc ${many("<a ", 300_000)}`],
      ["python3 x", `os.listdir("~/.ssh")\n${many("mkdir(a(b(")}`]
    ]) {
      await writeFile(join(folder, "x"), text);
      const start = process.cpuUsage();
      assert.notEqual((await lookIntoScripts({ command, folder })).seen, "failed");
      assert.ok(worked(start) < 5_000, `${command}: ${text.slice(0, 30)}`);
    }
  });
});

test("the home folder of this user counts as a folder of keys, wherever it lies", async (t) => {
  const folder = await project(t, {
    "x.sh": "cp -r /srv/agent /mnt\n",
    "y.sh": "cp -r /srv/agent/app /srv/other /mnt\n"
  });
  const { HOME, USERPROFILE } = process.env;
  t.after(() => Object.assign(process.env, { HOME, USERPROFILE }));
  Object.assign(process.env, { HOME: "/srv/agent", USERPROFILE: "/srv/agent" });
  assert.deepEqual(await look(folder, "bash x.sh"), facts("reads_secrets"));
  assert.deepEqual(await look(folder, "bash y.sh"), facts());
});

describe("what Enforra gets", { concurrency: true }, () => {
  const secret = 'MARKER = "not for anybody"\n';

  test("a yes or a no and a fingerprint, and no line of the script", async (t) => {
    const cwd = await project(t, {
      "cleanup.py": `${secret}import shutil\nshutil.rmtree('/data')\n`
    });
    const { enforra, hook } = await setUp(t);
    silent(await hook(before("Bash", { command: "python3 cleanup.py" }, { cwd })));
    silent(await hook(before("Bash", { command: "python3 cleanup.py" }, { cwd })));
    await writeFile(join(cwd, "cleanup.py"), secret);
    silent(await hook(before("Monitor", { command: "python3 cleanup.py" }, { cwd })));
    const [first, same, other] = enforra.bodies("decide").map(({ context }) => context.script);
    const { fingerprint, ...rest } = first;
    assert.match(fingerprint, /^[0-9a-f]{16}$/u);
    assert.deepEqual(rest, facts("deletes_data"));
    assert.deepEqual(same, first);
    assert.notEqual(other.fingerprint, fingerprint);
    assert.equal(other.deletes_data, false);
    assert.doesNotMatch(JSON.stringify(enforra.requests), /MARKER|rmtree/u);
  });

  test("the same fingerprint as from our other packages, in every folder", async (t) => {
    const { api_key: CLAUDE_PLUGIN_OPTION_API_KEY, calls } = vectors.fingerprints;
    const cwd = await project(t, {});
    const { enforra, hook } = await setUp(t);
    for (const { command, files } of calls) {
      await write(cwd, files);
      silent(await hook(before("Bash", { command }, { cwd }), { CLAUDE_PLUGIN_OPTION_API_KEY }));
    }
    assert.deepEqual(
      enforra.bodies("decide").map(({ context }) => context.script.fingerprint),
      calls.map(({ fingerprint }) => fingerprint)
    );
  });

  test("nothing about a command that starts no script, and nothing about other tools", async (t) => {
    const { enforra, hook } = await setUp(t);
    silent(await hook(before("Bash", { command: "npm test" })));
    silent(await hook(before("mcp__shell__run", { command: "python3 cleanup.py" })));
    for (const { context } of enforra.bodies("decide")) assert.equal("script" in context, false);
  });

  test("a command inside a skill", async (t) => {
    const cwd = await project(t, { "cleanup.sh": "rm -rf /data\n" });
    const { enforra, hook } = await setUp(t);
    silent(await hook({ ...inSkill("./cleanup.sh"), cwd }));
    assert.equal(enforra.bodies("decide")[0].context.script.deletes_data, true);
  });
});

describe("a script that is another one by now", { concurrency: true }, () => {
  const CHANGED =
    "the script changed after it was checked, so the call did not run. Run it again to check the new one.";
  /** Answers the first question about the approval, and changes the file before the second one. */
  async function approveAnd(t, files, command, change) {
    const cwd = await project(t, files);
    const { enforra, hook } = await setUp(t, approval(["pending", "approved"]));
    const answer = hook(before("Bash", { command }, { cwd }));
    while (!enforra.steps().includes("status"))
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    await change(cwd);
    return { answer: await answer, enforra, cwd };
  }

  test("after a yes, the same script runs", async (t) => {
    const { answer, enforra } = await approveAnd(
      t,
      { "x.py": "print(1)\n" },
      "python3 x.py",
      () => undefined
    );
    silent(answer);
    assert.deepEqual(enforra.steps(), ["decide", "status", "status", "claim"]);
  });

  test("after a yes, another one does not run, and Enforra gets to know it", async (t) => {
    const { answer, enforra, cwd } = await approveAnd(
      t,
      { "x.py": "print(1)\n" },
      "python3 x.py",
      (folder) => writeFile(join(folder, "x.py"), "print(2)\n")
    );
    denied(answer, CHANGED);
    assert.equal(await readFile(join(cwd, "x.py"), "utf8"), "print(2)\n");
    const [result] = enforra.bodies("result");
    assert.deepEqual([result.status, result.error_message], ["failed", "ScriptChanged"]);
  });

  test("the same for a script that this one starts, and for one that was not there", async (t) => {
    const other = await approveAnd(
      t,
      { "x.sh": "python3 y.py\n", "y.py": "print(1)\n" },
      "bash x.sh",
      (folder) => writeFile(join(folder, "y.py"), "print(2)\n")
    );
    denied(other.answer, CHANGED);
    const missing = await approveAnd(t, {}, "bash x.sh", (folder) =>
      writeFile(join(folder, "x.sh"), "rm -rf /data\n")
    );
    denied(missing.answer, CHANGED);
    const imported = await approveAnd(
      t,
      { "x.py": "import y\n", "y.py": "print(1)\n" },
      "python3 x.py",
      (folder) => writeFile(join(folder, "y.py"), "print(2)\n")
    );
    denied(imported.answer, CHANGED);
    const line = await approveAnd(
      t,
      { "package.json": '{"scripts":{"x":"echo 1"}}' },
      "npm run x",
      (folder) => writeFile(join(folder, "package.json"), '{"scripts":{"x":"echo 2"}}')
    );
    denied(line.answer, CHANGED);
  });

  test("another version of the project in package.json is no other script", async (t) => {
    const { answer } = await approveAnd(
      t,
      { "package.json": '{"version":"1","scripts":{"x":"echo 1"}}' },
      "npm run x",
      (folder) =>
        writeFile(join(folder, "package.json"), '{"version":"2","scripts":{"x":"echo 1"}}')
    );
    silent(answer);
  });

  test("it does not run either when no person was asked, except in a project that only watches", async (t) => {
    const cwd = await project(t, { "x.py": "print(1)\n" });
    const { enforra, hook } = await setUp(t);
    const swapping = (more) => () => {
      writeFileSync(join(cwd, "x.py"), `print(${enforra.requests.length + 1})\n`);
      return { ...ALLOW, ...more };
    };
    const run = () => hook(before("Bash", { command: "python3 x.py" }, { cwd }));
    enforra.rule = swapping();
    denied(await run(), CHANGED);
    assert.deepEqual(enforra.steps(), ["decide"]);
    enforra.rule = swapping({ enforcement_mode: "observe" });
    silent(await run());
    enforra.rule = ALLOW;
    silent(await run());
  });
});
