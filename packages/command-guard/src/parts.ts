import {
  COMMAND_STARTERS,
  OPTIONS_WITH_VALUE,
  SHELL_EXECUTABLES,
  SHELL_KEYWORDS
} from "./defaults.js";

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
const OPERATORS = ["&&", "||", "|&", "|", ";", "&"];

/** The programs of a command line, such as the two in `cd web && npm install zod`. */
export function splitCommand(argv: readonly string[]): CommandPart[] {
  const [text = ""] = argv;
  return argv.length === 1 && /\s/.test(text) ? partsOfText(text, 1) : partsOfWords(argv, 1);
}

/** `/usr/bin/git` and `git.exe` are git. */
export function programName(word = ""): string {
  if (substitutedCommand(word) !== undefined) {
    return word;
  }
  return (word.split(/[/\\]/).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "");
}

/** The command in `$(curl ...)` or `<(curl ...)`, whose output the shell puts in this place. */
export function substitutedCommand(word: string): string | undefined {
  return /^(?:[$<]\(|`)\s*([^\s)`]+)/.exec(word)?.[1];
}

/** The arguments after the options in front, so `web install` does not become the subcommand of `npm --prefix web`. */
export function wordsAfterOptions(argv: readonly string[]): string[] {
  const optionsWithValue = OPTIONS_WITH_VALUE[programName(argv[0])] ?? [];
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
    if (optionsWithValue.includes(word)) {
      index += 1;
    }
  }

  return argv.slice(index);
}

/** What `sudo`, `env` or `xargs` start. Empty when there is nothing, as in a plain `env`. */
export function startedCommand(argv: readonly string[]): string[] {
  const program = programName(argv[0]);
  if (!COMMAND_STARTERS.includes(program)) {
    return [];
  }

  const words = wordsAfterOptions(argv);
  const start = words.findIndex((word) => !isAssignment(word));
  const command = start === -1 ? [] : words.slice(start);
  return program === "timeout" ? command.slice(1) : command;
}

function partsOfWords(words: readonly string[], depth: number): CommandPart[] {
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

  return parts;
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
          ...partsOfText(shellText(argv), depth + 1)
        ];
  return [{ argv, isPiped, inner }];
}

/** The commands that stand in an argument as a text, as in `sh -c "..."` and `ssh host "..."`. */
function shellText(argv: readonly string[]): string {
  const program = programName(argv[0]);
  if (program === "ssh") {
    return wordsAfterOptions(argv).slice(1).join(" ");
  }
  if (!SHELL_EXECUTABLES.includes(program)) {
    return "";
  }

  const option = argv.findIndex((word) => /^-[a-zA-Z]*c$/.test(word));
  return option === -1 ? "" : (argv[option + 1] ?? "");
}

function partsOfText(text: string, depth: number): CommandPart[] {
  if (text.trim().length === 0) {
    return [];
  }

  const { words, substitutions } = readShellText(text);
  return [
    ...partsOfWords(words, depth),
    ...(depth >= MAX_DEPTH ? [] : substitutions.flatMap((inner) => partsOfText(inner, depth + 1)))
  ];
}

function isAssignment(word: string): boolean {
  return /^[A-Za-z_]\w*=/.test(word);
}

/** Reads a text as a shell does, as far as this is needed to tell programs, quoted texts and operators apart. */
function readShellText(text: string): { words: string[]; substitutions: string[] } {
  const words: string[] = [];
  const substitutions: string[] = [];
  let word: string | undefined;
  const add = (more: string): void => {
    word = (word ?? "") + more;
  };
  const endWord = (): void => {
    if (word !== undefined) {
      // A quoted "|" is a text. With the space, nobody takes it for the operator.
      words.push(OPERATORS.includes(word) ? `${word} ` : word);
    }
    word = undefined;
  };
  const addSubstitution = (start: number, open: number, end: number): number => {
    substitutions.push(text.slice(open, end));
    add(text.slice(start, end + 1));
    return end;
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);

    if (char === "\\") {
      add(next === "\n" ? "" : next);
      index += 1;
    } else if (char === "'") {
      const end = indexOrEnd(text, "'", index + 1);
      add(text.slice(index + 1, end));
      index = end;
    } else if (char === '"') {
      const end = endOfQuote(text, index);
      add(unquote(text.slice(index + 1, end)));
      substitutions.push(...substitutionsIn(text.slice(index + 1, end)));
      index = end;
    } else if ((char === "$" || char === "<" || char === ">") && next === "(") {
      index = addSubstitution(index, index + 2, endOfParentheses(text, index + 1));
    } else if (char === "`") {
      index = addSubstitution(index, index + 1, indexOrEnd(text, "`", index + 1));
    } else if (char === "#" && word === undefined) {
      index = indexOrEnd(text, "\n", index) - 1;
    } else if (char === "\n" || char === "(" || char === ")") {
      endWord();
      words.push(";");
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === "&" && (next === ">" || /[<>]$/.test(word ?? ""))) {
      add(char); // A part of a redirection such as 2>&1.
    } else {
      const operator = OPERATORS.find((candidate) => text.startsWith(candidate, index));
      if (operator === undefined) {
        add(char);
      } else {
        endWord();
        words.push(operator);
        index += operator.length - 1;
      }
    }
  }

  endWord();
  return { words, substitutions };
}

/** In double quotes, `$(...)` and backticks still run. */
function substitutionsIn(quoted: string): string[] {
  const found: string[] = [];
  for (let index = 0; index < quoted.length; index += 1) {
    const char = quoted.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "`") {
      const end = indexOrEnd(quoted, "`", index + 1);
      found.push(quoted.slice(index + 1, end));
      index = end;
    } else if (char === "$" && quoted.charAt(index + 1) === "(") {
      const end = endOfParentheses(quoted, index + 1);
      found.push(quoted.slice(index + 2, end));
      index = end;
    }
  }
  return found;
}

function unquote(quoted: string): string {
  return quoted.replace(/\\(["\\$`])/g, "$1");
}

function endOfQuote(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "$" && text.charAt(index + 1) === "(") {
      index = endOfParentheses(text, index + 1);
    } else if (char === '"') {
      return index;
    }
  }
  return text.length;
}

function endOfParentheses(text: string, start: number): number {
  let open = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "'") {
      index = indexOrEnd(text, "'", index + 1);
    } else if (char === "(") {
      open += 1;
    } else if (char === ")") {
      open -= 1;
      if (open === 0) {
        return index;
      }
    }
  }
  return text.length;
}

function indexOrEnd(text: string, wanted: string, from: number): number {
  const index = text.indexOf(wanted, from);
  return index === -1 ? text.length : index;
}
