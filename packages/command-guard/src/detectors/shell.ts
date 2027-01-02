import {
  CODE_EXECUTABLES,
  INLINE_PROGRAM_OPTIONS,
  NETWORK_DOWNLOAD_EXECUTABLES,
  PIPE_RUNTIMES,
  SHELL_EXECUTABLES,
  WINDOWS_SHELLS
} from "../defaults.js";
import {
  entryOf,
  isCommandOption,
  programName,
  substitutedCommand,
  windowsText,
  wordsAfterOptions
} from "../parts.js";
import type { CommandDetector, CommandRisk, CommandSignal } from "../types.js";

export const shellDetector: CommandDetector = (input) => {
  const { executable, argv, isPiped = false } = input;
  const isShell = SHELL_EXECUTABLES.includes(executable);
  const isCodeExec = CODE_EXECUTABLES.includes(executable) || executable === "bun";
  const runsInput =
    isPiped && PIPE_RUNTIMES.includes(executable) && readsProgramFromInput(executable, argv);
  // `sh -c "$(curl ...)"` and `bash <(curl ...)`
  const runsDownload =
    isDownloaded(argv[0]) || (isShell && isDownloaded(wordsAfterOptions(argv)[0]));

  if (!isShell && !isCodeExec && !runsDownload) {
    return null;
  }

  const signals: CommandSignal[] = [];
  let suggestedRisk: CommandRisk = "medium";
  let tool = "command.exec";
  let category = "unknown";

  if (isShell) {
    signals.push("shell_execution");
    tool = "shell.exec";
    category = "shell_command";
  }

  if (isCodeExec) {
    signals.push("code_execution");
    tool = executable === "node" || executable === "nodejs" ? "node.exec" : "command.exec";
    category = "code_execution";
    suggestedRisk = "low";
  }

  if (runsInput || runsDownload) {
    signals.push("download_and_execute", "code_execution");
    category = "download_and_execute";
    suggestedRisk = "high";
  }

  return {
    tool,
    category,
    signals,
    suggestedRisk,
    matchedDetectors: ["shell"]
  };
};

/** A plain `sh` or `python3 -` runs what comes through the pipe. `python3 -m json.tool` and `node a.js` only read it. */
function readsProgramFromInput(executable: string, argv: string[]): boolean {
  const options = argv.slice(1);

  if (WINDOWS_SHELLS.includes(executable)) {
    // `-File`, `-EncodedCommand` and `a.ps1` are programs of their own. `-ExecutionPolicy` is not.
    const hasProgram = options.some((word) => /^[-/](?:f|e(?:c|n|$))|\.ps1$/i.test(word));
    return !hasProgram && ["", "-"].includes(windowsText(argv));
  }
  if (SHELL_EXECUTABLES.includes(executable)) {
    if (options.some(isCommandOption)) return false;
    if (options.some((word) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(word))) return true;
  }
  if (options.some((word) => entryOf(INLINE_PROGRAM_OPTIONS, executable)?.test(word))) {
    return false;
  }

  const words = wordsAfterOptions(argv);
  const [program = "-"] = words[0] === "run" ? words.slice(1) : words;
  return program === "-" || program === "/dev/stdin";
}

function isDownloaded(word = ""): boolean {
  return NETWORK_DOWNLOAD_EXECUTABLES.includes(programName(substitutedCommand(word)));
}
