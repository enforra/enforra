/**
 * What the scripts do that a tool call starts. `python3 cleanup.py` shows a name, and not what happens. So the script is
 * read here, on this computer, and Enforra gets a yes or a no to a few questions. No line of it is sent.
 *
 * The reading itself is the same as in our plugin for Claude Code. This file finds the commands in the arguments of a tool.
 */
import { createHmac } from "node:crypto";
import { lookIntoScripts, type ScriptFacts } from "../../claude-code/plugin/hooks/scripts.mjs";
import { lastWord, meaningOf, sameName, words } from "./texts.js";

/** The fingerprint is another one as soon as a script is, and the same in all our plugins. Without the API key, nobody can guess a script from it. */
export type Script = ScriptFacts & { fingerprint: string };

const COMMAND = words("command cmd");
const COMMANDS = words("commands cmds");
const IS_A_SHELL =
  /(?:^|_)(?:(?:ba|z)?sh|(?:power_?)?shell|pwsh|terminal|console|cmd|commands?)(?:_|$)/u;
const IS_POWERSHELL = /(?:^|_)(?:power_?shell|pwsh)(?:_|$)/u;
/** What a tool like "bash" may call its command. In other tools, these are something else. */
const COMMAND_OF_A_SHELL = words("arg1 code input line script text");
/** { command: 'python3', args: ['x.py'], cwd: 'app' } */
const ARGUMENTS = words("args argv arguments");
const FOLDER = words("cwd workdir work_dir working_dir working_directory");

/** Undefined when the call starts no script. `folder` is where the tools run their commands. */
export async function factsAboutScripts(
  tool: string,
  args: unknown,
  folder: string,
  apiKey: string
): Promise<Script | undefined> {
  const facts: ScriptFacts = {
    deletes_data: false,
    reads_secrets: false,
    uses_network: false,
    hides_code: false,
    not_read: false
  };
  const seen: string[] = [];
  const name = sameName(tool);
  const isPowerShell = IS_POWERSHELL.test(name);
  for (const command of commandsIn(args, IS_A_SHELL.test(name), isPowerShell)) {
    const found = await lookIntoScripts({ command, folder, isPowerShell });
    if (!found) continue;
    seen.push(found.seen);
    for (const fact of Object.keys(facts) as (keyof ScriptFacts)[])
      facts[fact] ||= found.facts[fact];
  }
  if (seen.length === 0) return undefined;
  return {
    ...facts,
    fingerprint: createHmac("sha256", apiKey).update(seen.join("\n")).digest("hex").slice(0, 16)
  };
}

/** As lines of shell. The arguments can lie in each other: { actions: [{ command: '...' }] }. */
function commandsIn(value: unknown, isShell: boolean, isPowerShell: boolean): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => commandsIn(item, isShell, isPowerShell));
  if (typeof value !== "object" || value === null) return [];
  const entries = Object.entries(value).map(([name, item]): [string, unknown] => [
    sameName(name),
    item
  ]);
  const own = (names: ReadonlySet<string>): unknown =>
    entries.find(([name]) => names.has(name))?.[1];
  const [more, folder] = [own(ARGUMENTS), own(FOLDER)];
  return entries.flatMap(([name, item]) => {
    const command = commandOf(name, item, isShell, isPowerShell);
    if (command === undefined) return commandsIn(item, isShell, isPowerShell);
    const whole = areTexts(more) ? `${command} ${inOneLine(more)}` : command;
    return typeof folder === "string" && folder !== ""
      ? `cd ${inOneLine([folder])} && ${whole}`
      : whole;
  });
}

function commandOf(
  name: string,
  value: unknown,
  isShell: boolean,
  isPowerShell: boolean
): string | undefined {
  const last = lastWord(meaningOf(name));
  const isList = COMMANDS.has(last);
  if (!isList && !COMMAND.has(last) && !(isShell && COMMAND_OF_A_SHELL.has(name))) return undefined;
  if (typeof value === "string") return value;
  if (isList && Array.isArray(value)) {
    // ['cd app', 'python3 x.py'] or [['python3', 'x.py'], ['ls']]
    const lines = value.map((item) => (areTexts(item) ? started(item, isPowerShell) : item));
    return areTexts(lines) ? lines.join("\n") : undefined;
  }
  return areTexts(value)
    ? value.length === 1
      ? value[0]
      : started(value, isPowerShell)
    : undefined; // ['python3', 'x.py']
}

/** A list of words starts the first one. In PowerShell, a line that begins with a text in quotes would only say it. */
const started = (parts: readonly string[], isPowerShell: boolean): string =>
  (isPowerShell ? "& " : "") + inOneLine(parts);

const areTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const inOneLine = (parts: readonly string[]): string =>
  parts.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
