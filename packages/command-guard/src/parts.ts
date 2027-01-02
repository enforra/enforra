import {
  COMMAND_STARTERS,
  GIT_READ_SUBCOMMANDS,
  GIT_WRITE_SUBCOMMANDS,
  OPTIONS_WITH_VALUE,
  PACKAGE_EXECUTION_SUBCOMMANDS,
  PACKAGE_INSTALL_SUBCOMMANDS,
  PACKAGE_MUTATION_SUBCOMMANDS,
  PACKAGE_OTHER_SUBCOMMANDS,
  SHELL_EXECUTABLES,
  SHELL_KEYWORDS,
  WINDOWS_COMMANDS,
  WINDOWS_SHELLS
} from "./defaults.js";
import { OPERATORS, readShellText, type ShellText } from "./shell-text.js";

/** One program of a command line with its arguments. */
export interface CommandPart {
  argv: string[];
  /** It reads what the program before it writes, as in `a | b`. */
  isPiped: boolean;
  /** What it starts itself, as in `sudo npm install` and `sh -c "npm install"`. */
  inner: CommandPart[];
}

/** Commands inside of commands inside of commands are followed so far, and no further. */
const MAX_DEPTH = 5;

/** The programs of a command line, such as the two in `cd web && npm install zod`. */
export function splitCommand(argv: readonly string[]): CommandPart[] {
  const [text = ""] = argv;
  return argv.length === 1 && /\s/.test(text) ? partsOfText(text, 1) : partsOfWords(argv, 1);
}

/** `/usr/bin/git` and `git.exe` are git, and `PowerShell.exe` is powershell. */
export function programName(word = ""): string {
  if (substitutedCommand(word) !== undefined) {
    return word;
  }
  const name = (word.split(/[/\\]/).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "");
  return WINDOWS_SHELLS.includes(name.toLowerCase()) ? name.toLowerCase() : name;
}

/** A program can have the name `constructor`. Every object has such a field, and it is no entry of a list. */
export function entryOf<T>(list: Readonly<Record<string, T>>, program: string): T | undefined {
  return Object.hasOwn(list, program) ? list[program] : undefined;
}

/** The command in `$(curl ...)` or `<(curl ...)`, whose output the shell puts in this place. */
export function substitutedCommand(word: string): string | undefined {
  return /^(?:[$<]\(|`)\s*([^\s)`]+)/.exec(word)?.[1];
}

const PACKAGE_SUBCOMMANDS = [
  ...PACKAGE_INSTALL_SUBCOMMANDS,
  ...PACKAGE_MUTATION_SUBCOMMANDS,
  ...PACKAGE_EXECUTION_SUBCOMMANDS,
  ...PACKAGE_OTHER_SUBCOMMANDS
];
const SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  bun: PACKAGE_SUBCOMMANDS,
  git: [...GIT_READ_SUBCOMMANDS, ...GIT_WRITE_SUBCOMMANDS],
  npm: PACKAGE_SUBCOMMANDS,
  pnpm: PACKAGE_SUBCOMMANDS,
  yarn: PACKAGE_SUBCOMMANDS
};

/** The arguments after the options in front, so `web install` does not become the subcommand of `npm --prefix web`. */
export function wordsAfterOptions(all: readonly string[]): string[] {
  const argv = withoutRedirections(all);
  const program = programName(argv[0]);
  const optionsWithValue = entryOf(OPTIONS_WITH_VALUE, program) ?? [];
  const subcommands = entryOf(SUBCOMMANDS, program) ?? [];
  /** The value of an option that is not in the list, as in `npm --fund false install`. */
  const last = argv.map((word) => subcommands.includes(word)).lastIndexOf(true);
  const isValue = (index: number): boolean =>
    index < last && !subcommands.includes(argv[index] ?? "");
  let index = 1;

  for (; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    if (word === "--") {
      index += 1;
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      break;
    }
    if (optionsWithValue.includes(word) || (!word.includes("=") && isValue(index + 1))) {
      index += 1;
    }
  }

  const words = argv.slice(index);
  // `yarn workspace web add zod` is `yarn add zod` in another folder.
  return program === "yarn" && words[0] === "workspace" ? words.slice(2) : words;
}

/** In `sh -c "..."` and `bash -lce "..."`, the next word is a command. */
export function isCommandOption(word: string): boolean {
  return /^-[a-zA-Z]+$/.test(word) && word.includes("c");
}

/** PowerShell takes the beginning of a name for the whole: `-Command`, `-Com` and `-c` are the same. */
export function isPowerShellOption(word: string, name: string): boolean {
  const [, given = ""] = /^(?:--?|\/)([a-z]+)(?::.*)?$/i.exec(word) ?? [];
  return given !== "" && name.startsWith(given.toLowerCase());
}

/** What stands behind `cmd /c`, `powershell -Command` and `iex`. All words that follow belong to it. */
export function windowsText(argv: readonly string[]): string {
  const program = programName(argv[0]);
  const args = argv.slice(1);
  if (runsText(program)) {
    return args.filter((word) => !isPowerShellOption(word, "command")).join(" ");
  }
  if (program === "cmd") {
    // `/cdel a.txt` is fine as well, and in Git Bash people write `cmd //c`.
    const option = args.findIndex((word) => /^\/{1,2}[ck]/i.test(word));
    const [first = "", ...others] = option === -1 ? [] : args.slice(option);
    return [first.replace(/^\/+./, ""), ...others].join(" ");
  }
  const option = args.findIndex((word) => isPowerShellOption(word, "command"));
  return option === -1 ? "" : args.slice(option + 1).join(" ");
}

const runsText = (program: string): boolean =>
  WINDOWS_COMMANDS.runsText.includes(program.toLowerCase());

/** The files that a command writes with `>` or `>>`. `2>&1` and `/dev/null` are none. */
export function writtenFiles(argv: readonly string[]): string[] {
  return argv.flatMap((word, index) => {
    const [, target] = /^(?:\d*|&)>{1,2}\|?(.*)$/s.exec(word) ?? [];
    const file = target === "" ? (argv[index + 1] ?? "") : (target ?? "");
    return file === "" || /^(?:&[\d-]|\/dev\/(?:null|stdout|stderr|tty)$)/.test(file) ? [] : [file];
  });
}

/** What `sudo`, `env` or `xargs` start. Empty when there is nothing, as in a plain `env`. */
export function startedCommand(argv: readonly string[]): string[] {
  const program = programName(argv[0]);
  if (!COMMAND_STARTERS.includes(program)) {
    return [];
  }

  if (program === "command" && argv.some((word) => /^-[vV]$/.test(word))) {
    return []; // It only asks where a program is.
  }

  const words = wordsAfterOptions(argv);
  const start = words.findIndex((word) => !isAssignment(word));
  const command = start === -1 ? [] : words.slice(start);
  return program === "timeout" ? command.slice(1) : command;
}

function partsOfWords(
  words: readonly string[],
  depth: number,
  documents: ShellText["documents"] = []
): CommandPart[] {
  const parts: CommandPart[] = [];
  let current: string[] = [];
  let isPiped = false;

  for (const word of [...words, ";"]) {
    if (!OPERATORS.includes(word)) {
      current.push(word);
      continue;
    }
    parts.push(...partsOfProgram(current, isPiped, depth));
    current = [];
    isPiped = word === "|" || word === "|&";
  }

  // In `echo "npm install zod" > setup.sh && bash setup.sh`, the line writes a script and runs it.
  const started = new Set(startedScripts(parts));
  const scripts = [...documents, ...parts.map(({ argv }) => ({ lines: echoed(argv), words: argv }))]
    .filter(({ words: writer }) => writtenFiles(writer).some((file) => started.has(inFolder(file))))
    .map(({ lines }) => lines);
  return depth >= MAX_DEPTH
    ? parts
    : [...parts, ...scripts.flatMap((lines) => partsOfText(lines, depth + 1))];
}

function echoed(argv: readonly string[]): string {
  return ["echo", "printf"].includes(programName(argv[0])) ? wordsAfterOptions(argv).join(" ") : "";
}

/** The files that can be a script which runs, as in `bash setup.sh`, `. setup.sh` and `./setup.sh`. */
function startedScripts(parts: readonly CommandPart[]): string[] {
  return parts.flatMap(({ argv: [program = "", ...args], inner }) => {
    const isShell = [...SHELL_EXECUTABLES, "source", "."].includes(programName(program));
    return [program, ...(isShell ? args : [])].map(inFolder).concat(startedScripts(inner));
  });
}

/** `./setup.sh` is `setup.sh`. */
function inFolder(file: string): string {
  return file.replace(/^\.\//, "");
}

function partsOfProgram(words: string[], isPiped: boolean, depth: number): CommandPart[] {
  const start = words.findIndex((word) => !SHELL_KEYWORDS.includes(word) && !isAssignment(word));
  const argv = start === -1 ? [] : words.slice(start);
  if (argv.length === 0) {
    return [];
  }

  const inner =
    depth >= MAX_DEPTH
      ? []
      : [
          ...partsOfProgram(startedCommand(argv), isPiped, depth + 1),
          ...(isForWindows(argv)
            ? partsOfText(windowsText(argv), depth + 1, true)
            : partsOfText(shellText(argv), depth + 1))
        ];
  return [{ argv, isPiped, inner }];
}

function isForWindows(argv: readonly string[]): boolean {
  const program = programName(argv[0]);
  return WINDOWS_SHELLS.includes(program) || runsText(program);
}

/** The commands that stand in an argument as a text, as in `sh -c "..."`, `ssh host "..."` and `trap "..." EXIT`. */
function shellText(argv: readonly string[]): string {
  const program = programName(argv[0]);
  if (program === "ssh") {
    return wordsAfterOptions(argv).slice(1).join(" ");
  }
  if (program === "eval") {
    return argv.slice(1).join(" ");
  }
  if (program === "trap") {
    return wordsAfterOptions(argv)[0]?.replace(/^-$/, "") ?? "";
  }
  if (!SHELL_EXECUTABLES.includes(program)) {
    return "";
  }

  const option = argv.findIndex(isCommandOption);
  return option === -1 ? "" : (argv.slice(option + 1).find((word) => !/^[-+]/.test(word)) ?? "");
}

function partsOfText(text: string, depth: number, isWindows = false): CommandPart[] {
  if (text.trim().length === 0) {
    return [];
  }

  const { words, commands, documents } = readShellText(text, isWindows);
  return [
    ...partsOfWords(words, depth, documents),
    ...(depth >= MAX_DEPTH
      ? []
      : commands.flatMap((inner) => partsOfText(inner, depth + 1, isWindows)))
  ];
}

function isAssignment(word: string): boolean {
  return /^[A-Za-z_]\w*=/.test(word);
}

/** `> a.txt`, `2>&1` and `< a.txt` are no arguments: the shell takes them out before the program starts. */
function withoutRedirections(argv: readonly string[]): string[] {
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index] ?? "";
    const target = /^(?:\d*|&)(?:>{1,2}\|?|<{1,3})(?!\()(.*)$/s.exec(word)?.[1];
    if (target === undefined) rest.push(word);
    else if (target === "") index += 1; // The file is the next word.
  }
  return rest;
}
