import { SHELL_EXECUTABLES } from "./defaults.js";

export const OPERATORS = ["&&", "||", "|&", "|", ";", "&"];

export interface ShellText {
  /** Words and operators. */
  words: string[];
  /** More commands in the text: in `$(...)` and backticks, and the lines that a shell gets as its input. */
  commands: string[];
  /** The lines of other documents, and the words of the command that gets them. */
  documents: { lines: string; words: string[] }[];
}

/** `<<'EOF'` or `<<-EOF`: the lines up to that word are the input of the program. */
interface HereDocument {
  word: string;
  mayHaveTabs: boolean;
  /** Then `$(...)` in these lines is only a text. */
  isQuoted: boolean;
  /** Where the line goes on. */
  end: number;
}

/** No text on a command line can have this character, so it can stand for a backslash that is a part of a path. */
const PATH_BACKSLASH = "\0";
/** `C:\a\b`, `~\a`, `.\a`, `%TEMP%\a` and `$env:TEMP\a`. A backslash in front of a quote stays what it is on Linux. */
const WINDOWS_PATH =
  /(?<![^\s"'=(@,;&|<>])(?:[a-z]:|~|\.{1,2}|%\w+%|\$(?:env:)?\w+)(?:\\[^\s"'`\\;&|<>()]+)+/gi;

/**
 * For Linux, a backslash takes the special meaning from the next character. In a text for `cmd` or PowerShell, and in a
 * path of Windows, it is a character like all others.
 */
export function readShellText(text: string, isWindows = false): ShellText {
  const keep = (part: string): string => part.replaceAll("\\", PATH_BACKSLASH);
  const back = (part: string): string => part.replaceAll(PATH_BACKSLASH, "\\");
  const { words, commands, documents } = readText(
    isWindows ? keep(text) : text.replace(WINDOWS_PATH, keep)
  );
  return {
    words: words.map(back),
    commands: commands.map(back),
    documents: documents.map(({ lines, words: writer }) => ({
      lines: back(lines),
      words: writer.map(back)
    }))
  };
}

/** Reads a text as a shell does, as far as this is needed to tell programs, quoted texts and operators apart. */
function readText(text: string): ShellText {
  const words: string[] = [];
  const commands: string[] = [];
  const read: ShellText["documents"] = [];
  let word: string | undefined;
  let documents: HereDocument[] = [];
  let lineStart = 0; // in `words`

  const add = (more: string): void => {
    word = (word ?? "") + more;
  };
  const endWord = (): void => {
    if (word !== undefined) {
      // A quoted "|" or ">" is a text. With the space, nobody takes it for an operator.
      const looksLikeOperator = OPERATORS.includes(word) || /^(?:\d*|&)>/.test(word);
      words.push(looksLikeOperator ? ` ${word}` : word);
    }
    word = undefined;
  };
  const addSubstitution = (start: number, open: number): number => {
    const end = text.charAt(open) === "`" ? indexOrEnd(text, "`", open + 1) : endOf(text, open);
    commands.push(text.slice(open + 1, end));
    add(text.slice(start, end + 1));
    return end;
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);

    if (char === "\\") {
      if (next !== "\n") add(next);
      index += 1;
    } else if (char === "'") {
      const end = indexOrEnd(text, "'", index + 1);
      add(text.slice(index + 1, end));
      index = end;
    } else if (char === '"') {
      const end = endOf(text, index);
      const quoted = text.slice(index + 1, end);
      add(quoted.replace(/\\(["\\$`])/g, "$1"));
      commands.push(...substitutionsIn(quoted));
      index = end;
    } else if (/[$<>]/.test(char) && next === "(") {
      index = addSubstitution(index, index + 1);
    } else if (char === "`") {
      index = addSubstitution(index, index);
    } else if (char === "#" && word === undefined) {
      index = indexOrEnd(text, "\n", index) - 1;
    } else if (char === "<" && next === "<") {
      const document = readHereDocument(text, index);
      endWord();
      if (document === undefined) {
        words.push("<<<");
        index += 2;
      } else {
        documents.push(document);
        index = document.end - 1;
      }
    } else if (char === "\n") {
      endWord();
      const line = words.slice(lineStart);
      const isInputOfShell = line.some(isShellOrRemote);
      for (const document of documents) {
        const { lines, end } = readLines(text, index + 1, document);
        read.push({ lines, words: line });
        commands.push(
          ...(isInputOfShell ? [lines] : document.isQuoted ? [] : substitutionsIn(lines))
        );
        index = end;
      }
      documents = [];
      // After one of these, a command goes on in the next line.
      if (!["|", "|&", "&&", "||"].includes(words.at(-1) ?? "")) words.push(";");
      lineStart = words.length;
    } else if (char === "(" || char === ")") {
      endWord();
      words.push(";");
    } else if (/\s/.test(char)) {
      endWord();
    } else if (char === ">" || (char === "&" && next === ">")) {
      const isNumberInFront = word !== undefined && /^\d+$/.test(word); // as in 2>
      if (isNumberInFront) word = undefined;
      endWord();
      const [redirection = char] =
        /^&?>{1,2}(?:\||&[\d-]*)?/.exec(text.slice(index, index + 8)) ?? [];
      words.push(redirection);
      index += redirection.length - 1;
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
  return { words, commands, documents: read };
}

/** In double quotes and in the lines of a document, `$(...)` and backticks still run. */
function substitutionsIn(text: string): string[] {
  const found: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    const isBacktick = char === "`";
    if (char === "\\") {
      index += 1;
    } else if (isBacktick || (char === "$" && text.charAt(index + 1) === "(")) {
      const open = isBacktick ? index : index + 1;
      const end = isBacktick ? indexOrEnd(text, "`", open + 1) : endOf(text, open);
      found.push(text.slice(open + 1, end));
      index = end;
    }
  }
  return found;
}

/** Where the `(` or the `"` at `start` is closed. Each of them can stand inside of the other. */
function endOf(text: string, start: number): number {
  const open = [text.charAt(start)];
  let documents: HereDocument[] = [];

  for (let index = start + 1; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (open.at(-1) === '"') {
      if (char === '"') {
        open.pop();
      } else if (char === "$" && text.charAt(index + 1) === "(") {
        open.push("(");
        index += 1;
      }
    } else if (char === "'") {
      index = indexOrEnd(text, "'", index + 1);
    } else if (char === '"' || char === "(") {
      open.push(char);
    } else if (char === ")") {
      open.pop();
    } else if (char === "#" && /\s/.test(text.charAt(index - 1))) {
      index = indexOrEnd(text, "\n", index) - 1;
    } else if (char === "<" && text.charAt(index + 1) === "<") {
      const document = readHereDocument(text, index);
      if (document !== undefined) documents.push(document);
      index = document === undefined ? index + 2 : document.end - 1;
    } else if (char === "\n") {
      for (const document of documents) index = readLines(text, index + 1, document).end;
      documents = [];
    }
    if (open.length === 0) {
      return index;
    }
  }
  return text.length;
}

/** Nothing for `<<<`, which is followed by a text and not by lines, and for the numbers in `((n = 1 << 3))`. */
function readHereDocument(text: string, start: number): HereDocument | undefined {
  const before =
    text
      .slice(Math.max(0, start - 200), start)
      .split("\n")
      .pop() ?? "";
  if (before.lastIndexOf("((") > before.lastIndexOf("))")) {
    return undefined;
  }

  const pattern = /<<(?!<)(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([^\s;&|<>()'"`]+))/y;
  pattern.lastIndex = start;
  const found = pattern.exec(text);
  if (found === null) {
    return undefined;
  }

  const [all, tabs, single, double, backslash, plain] = found;
  return {
    word: single ?? double ?? plain ?? "",
    mayHaveTabs: tabs === "-",
    isQuoted: plain === undefined || backslash !== "",
    end: start + all.length
  };
}

/** The lines of a document that begin at `start`, and the end of the line with its word. */
function readLines(
  text: string,
  start: number,
  { word, mayHaveTabs }: HereDocument
): { lines: string; end: number } {
  for (let lineStart = start; lineStart < text.length; ) {
    const lineEnd = indexOrEnd(text, "\n", lineStart);
    const line = text.slice(lineStart, lineEnd);
    if ((mayHaveTabs ? line.replace(/^\t+/, "") : line) === word) {
      return { lines: text.slice(start, lineStart), end: lineEnd };
    }
    lineStart = lineEnd + 1;
  }
  return { lines: text.slice(start), end: text.length };
}

function isShellOrRemote(word: string): boolean {
  const name = word.slice(word.lastIndexOf("/") + 1);
  return name === "ssh" || SHELL_EXECUTABLES.includes(name);
}

function indexOrEnd(text: string, wanted: string, from: number): number {
  const index = text.indexOf(wanted, from);
  return index === -1 ? text.length : index;
}
