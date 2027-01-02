import { WINDOWS_COMMANDS } from "../defaults.js";
import { isPowerShellOption, programName, type CommandPart } from "../parts.js";
import type { CommandDetector, CommandDetectorInput, CommandDetectorResult } from "../types.js";

/** The commands of `cmd` and PowerShell. Neither of them cares about upper and lower case. */
export const windowsDetector: CommandDetector = (input) => {
  const result = resultFor(input);
  return result && { ...result, matchedDetectors: ["windows"] };
};

function resultFor(input: CommandDetectorInput): CommandDetectorResult | null {
  const name = input.executable.toLowerCase();
  const args = input.argv.slice(1);
  if (WINDOWS_COMMANDS.reads.includes(name)) return fileResult("file.read", "file_read");
  if (WINDOWS_COMMANDS.writes.includes(name)) return fileResult("file.write", "file_write");
  if (WINDOWS_COMMANDS.deletes.includes(name)) return deletion(args);
  if (name === "rmdir" && args.some(isRecursive)) return deletion(args); // Only its `/s` is new here.
  if (WINDOWS_COMMANDS.downloads.includes(name)) return download(args);
  if (WINDOWS_COMMANDS.changesRights.includes(name)) return rightsResult;
  if (WINDOWS_COMMANDS.runsText.includes(name)) return textRun(args, input);
  return null;
}

const fileResult = (
  tool: "file.read" | "file.write",
  signal: "file_read" | "file_write"
): CommandDetectorResult => ({
  tool,
  category: "file_access",
  signals: [signal],
  suggestedRisk: signal === "file_read" ? "low" : "medium"
});

const rightsResult: CommandDetectorResult = {
  tool: "system.exec",
  category: "privilege_change",
  signals: ["privilege_change"],
  suggestedRisk: "high"
};

/** `/s`, also in `/s/q`, and `-Recurse` */
function isRecursive(word: string): boolean {
  return /^(?:\/\w)*\/s(?:\/\w)*$/i.test(word) || isPowerShellOption(word, "recurse");
}

function deletion(args: string[]): CommandDetectorResult {
  const isHigh = args.some(isRecursive);
  return {
    tool: "file.delete",
    category: isHigh ? "destructive_operation" : "file_access",
    signals: ["file_delete", "delete_operation"],
    suggestedRisk: isHigh ? "high" : "medium"
  };
}

function download(args: string[]): CommandDetectorResult {
  /** The value stands in the next word, or behind a colon as in `-Method:Post`. */
  const valueOf = (option: string): string | undefined => {
    const index = args.findIndex((word) => isPowerShellOption(word, option));
    return index === -1 ? undefined : (args[index]?.split(":")[1] ?? args[index + 1] ?? "");
  };
  const sends =
    ["body", "infile", "form"].some((option) => valueOf(option) !== undefined) ||
    !/^(?:get|head|options)$/i.test(valueOf("method") ?? "get") ||
    /^upload/i.test(valueOf("transfertype") ?? "");
  return {
    tool: "network.exec",
    category: sends ? "external_transfer" : "network_download",
    signals: sends ? ["network_download", "external_transfer"] : ["network_download"],
    suggestedRisk: sends ? "high" : "medium"
  };
}

function textRun(args: string[], { isPiped }: CommandDetectorInput): CommandDetectorResult {
  const runsOutput = isPiped || textsOf(args).some((word) => /^\$?\(/.test(word));
  return runsOutput
    ? RUNS_DOWNLOAD
    : {
        tool: "shell.exec",
        category: "shell_command",
        signals: ["shell_execution"],
        suggestedRisk: "medium"
      };
}

const textsOf = (args: string[]): string[] =>
  args.filter((word) => !isPowerShellOption(word, "command"));

export const RUNS_DOWNLOAD = {
  tool: "shell.exec",
  category: "download_and_execute",
  signals: ["shell_execution", "download_and_execute", "code_execution"],
  suggestedRisk: "high"
} satisfies CommandDetectorResult;

/**
 * In a line that is one text, `iex (iwr ...)` has become two commands, and nothing is left behind `iex`. Alone it is
 * also the console of Elixir, so it only counts when the line downloads something.
 */
export function hasBareTextRun(parts: readonly CommandPart[]): boolean {
  return parts.some(
    ({ argv: [program, ...args], inner }) =>
      (WINDOWS_COMMANDS.runsText.includes(programName(program).toLowerCase()) &&
        textsOf(args).length === 0) ||
      hasBareTextRun(inner)
  );
}

/** `(New-Object Net.WebClient).DownloadString(...)` downloads as well, and no detector knows it. */
export const namesDownload = (command: string): boolean =>
  /https?:|\bnet\.webclient\b/i.test(command);
