#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { check, verdictOf } from "./check.js";
import { fetchRuns } from "./fetch-runs.js";
import { isClaude, type Connection } from "./model.js";
import { readRuns } from "./n8n.js";
import { asHtml, asJson, asText } from "./report.js";

const HELP = `model-switch: what does your n8n agent do differently with another model?

1. Save the last runs of your agent. This only reads from n8n.

   N8N_API_KEY=... npx @enforra/model-switch save --n8n https://your-name.app.n8n.cloud --workflow <id>

2. Play them again with the new model. No real tool is called.

   OPENAI_API_KEY=... npx @enforra/model-switch check runs.json --to gpt-6-luna
   ANTHROPIC_API_KEY=... npx @enforra/model-switch check runs.json --to claude-sonnet-5-6

save   --n8n <address>      where your n8n is
       --workflow <id>      repeat for each workflow. The id is in its address: /workflow/<id>
       --limit <number>     runs per selected workflow, or total if none selected (default 20)
       --out <file>         runs.json if you leave it out

check  <file>               the saved runs
       --to <model>         the new model
       --from <model>       also ask the old one again, to see what varies anyway
       --tries <number>     how often to ask, because models do not always do the same. 3 if you leave it out
       --only <words>       questions containing these words, ignoring case
       --limit <number>     take the first runs after filtering
       --report <file>      report.html if you leave it out
       --json <file>        also write a JSON summary in saved run order
       --base-url <url>     something that speaks like OpenAI, such as Azure. Not for models of Claude

The runs hold what your customers wrote. They go to the model that you name, and nowhere else.`;

interface Io {
  env: Readonly<Record<string, string | undefined>>;
  out: (text: string) => void;
  /** Progress, and what went wrong. */
  say: (text: string) => void;
  fetch?: typeof fetch;
}

/** 0: everything is the same. 1: something is different. 2: it did not work. */
export async function run(args: readonly string[], io: Io): Promise<0 | 1 | 2> {
  try {
    const [command, ...rest] = args;
    if (command === "save") return await save(rest, io);
    if (command === "check") return await checkFile(rest, io);
    if (command === "--version" || command === "-v") {
      io.out(await version());
      return 0;
    }
    io.out(HELP);
    return command === undefined || command === "help" || command === "--help" || command === "-h"
      ? 0
      : 2;
  } catch (error) {
    io.say(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

/** From the package.json, which is found from `src` and from `dist` alike. */
async function version(): Promise<string> {
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8")
  );
  return String((manifest as { version: unknown }).version);
}

async function save(args: readonly string[], io: Io): Promise<0> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      n8n: { type: "string" },
      workflow: { type: "string", multiple: true },
      limit: { type: "string" },
      out: { type: "string" }
    }
  });
  if (!values.n8n) throw new Error("Say where your n8n is: --n8n https://your-name.app.n8n.cloud");
  const key = needed(io, "N8N_API_KEY", "Make a key in n8n under Settings, n8n API.");
  const n8n = { url: addressOf(values.n8n, "--n8n"), key, ...(io.fetch && { fetch: io.fetch }) };
  const limit = numberOf(values.limit, "--limit", 20);
  const workflows = new Set(values.workflow?.map((id) => id.trim()));
  if (workflows.has("")) throw new Error("--workflow needs an id.");

  const found: unknown[] = [];
  const agents = new Set<string>();
  let count = 0;
  let total = 0;
  let reason: string | undefined;
  for (const workflow of workflows.size ? workflows : [undefined]) {
    const executions = await fetchRuns(n8n, { limit, ...(workflow && { workflow }) });
    const { runs, skipped } = readRuns(executions);
    total += executions.length;
    if (!runs.length) {
      if (workflow) io.say(`No usable runs for workflow ${workflow}.`);
      reason ??= skipped[0]?.why;
      continue;
    }
    found.push(...executions);
    count += runs.length;
    for (const run of runs) agents.add(run.agent);
  }
  if (!count)
    throw new Error(
      `None of ${total} saved runs can be used. ${reason ? `For example, ${reason}.` : "Is there an AI Agent in this workflow?"}`
    );

  const file = values.out ?? "runs.json";
  // Only for the person who started it: the runs hold what customers wrote.
  await writeFile(file, JSON.stringify({ data: found }), { mode: 0o600 });
  io.out(
    `Saved ${count} ${count === 1 ? "run" : "runs"} of ${[...agents].join(", ")} in ${file}. They hold what your customers wrote, so keep the file to yourself.`
  );
  return 0;
}

async function checkFile(args: readonly string[], io: Io): Promise<0 | 1 | 2> {
  const text = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      to: text,
      from: text,
      tries: text,
      only: text,
      limit: text,
      report: text,
      json: text,
      "base-url": text
    }
  });
  const [file] = positionals;
  if (!file)
    throw new Error(
      "Say which file has the saved runs: model-switch check runs.json --to gpt-6-luna"
    );
  if (!values.to) throw new Error("Say which model is the new one: --to gpt-6-luna");
  const page = values.report ?? "report.html";
  if (values.json !== undefined) {
    if (!values.json.trim()) throw new Error("--json needs a file name.");
    if ((await isSameFile(file, values.json)) || (await isSameFile(page, values.json)))
      throw new Error("--json needs a separate file from the saved runs and HTML report.");
  }
  const { runs: all, skipped } = readRuns(await readJson(file));
  if (all.length === 0)
    throw new Error(
      `No run in ${file} can be used. ${skipped[0] ? `For example, ${skipped[0].why}.` : "It does not look like saved runs of n8n."}`
    );
  const only = values.only?.trim().toLowerCase();
  if (only === "") throw new Error("--only needs words to look for in the question.");
  const matching = only
    ? all.filter(({ talk }) => talk.at(-1)?.content.toLowerCase().includes(only))
    : all;
  if (matching.length === 0)
    throw new Error(`None of ${all.length} runs contains ${JSON.stringify(values.only)}.`);
  const runs = matching.slice(0, numberOf(values.limit, "--limit", matching.length));
  const tries = numberOf(values.tries, "--tries", 3);
  const { to, from } = values;
  const baseUrl = addressOf(values["base-url"] ?? "https://api.openai.com/v1", "--base-url");
  if (values["base-url"] !== undefined && [to, from ?? to].every(isClaude))
    throw new Error("--base-url is for models that speak like OpenAI, and not for Claude.");
  const connectionTo = (model: string): Connection => ({
    ...(isClaude(model)
      ? {
          key: needed(
            io,
            "ANTHROPIC_API_KEY",
            `It is the key of the account that pays for ${model}.`
          ),
          baseUrl: "https://api.anthropic.com/v1"
        }
      : {
          key: needed(io, "OPENAI_API_KEY", `It is the key of the account that pays for ${model}.`),
          baseUrl
        }),
    ...(io.fetch && { fetch: io.fetch })
  });
  const connection = connectionTo(to);
  const old = from ? { from, fromConnection: connectionTo(from) } : {};
  io.say(
    `Playing ${runs.length} runs ${tries === 1 ? "once" : `${tries} times`} with ${to}. No real tool is called.`
  );
  const checked = await check(connection, runs, {
    to,
    tries,
    ...old,
    onDone: (done, count) => io.say(`  ${done} of ${count}`)
  });
  const report = { to, checked, skipped, ...(from && { from }) };
  await writeFile(page, asHtml(report), { mode: 0o600 });
  // The answers have cost money, so they are on the screen before anything else can go wrong.
  io.out(`${asText(report)}\n\nThe whole report: ${page}`);
  if (values.json !== undefined) {
    // Case aliases may only be detectable once the report exists.
    if (await isSameFile(page, values.json))
      throw new Error("--json needs a separate file from the saved runs and HTML report.");
    await writeJson(values.json, asJson(report));
  }
  const verdicts = checked.map(verdictOf);
  if (verdicts.some((verdict) => !["same", "small", "unknown"].includes(verdict))) return 1;
  // A build must not take a key that has run out for a model that behaves differently, nor for one that does the same.
  return verdicts.includes("unknown") ? 2 : 0;
}

/** Also when a link, or capital letters on a Mac, lead to the same file by another name. */
async function isSameFile(one: string, other: string): Promise<boolean> {
  if (!relative(one, other)) return true;
  const [a, b] = await Promise.all([one, other].map((file) => stat(file).catch(() => null)));
  if (a && b) return a.ino === b.ino && a.dev === b.dev;
  // New outputs have no inode yet. Resolve directory links before comparing their names.
  const target = (path: string) => join(realpathSync(dirname(path)), basename(path));
  return !relative(target(one), target(other));
}

// Replace instead of truncating: writeFile's mode only applies to newly created files.
async function writeJson(file: string, text: string): Promise<void> {
  const folder = await mkdtemp(join(dirname(file), ".model-switch-"));
  try {
    const temp = join(folder, "result.json");
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function needed({ env }: Io, name: string, hint: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set ${name} first. ${hint}`);
  return value;
}

function numberOf(value: string | undefined, option: string, otherwise: number): number {
  if (value === undefined) return otherwise;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1)
    throw new Error(`${option} needs a number from 1 on`);
  return number;
}

function addressOf(value: string, option: string): string {
  const address = URL.canParse(value) ? new URL(value) : null;
  if (!address || !/^https?:$/u.test(address.protocol))
    throw new Error(`${option} needs an address that begins with https://`);
  return address.href;
}

async function readJson(file: string): Promise<unknown> {
  const text = await readFile(file, "utf8").catch(() => {
    throw new Error(`There is no file ${file}`);
  });
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${file} is no JSON`);
  }
}

/** npx starts a link to this file, so both names have to lead to the same place. */
function isStarted(): boolean {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isStarted()) {
  process.exitCode = await run(process.argv.slice(2), {
    env: process.env,
    out: (text) => console.log(text),
    say: (text) => console.error(text)
  });
}
