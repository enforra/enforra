import type { CommandPart } from "./parts.js";
import { entryOf, programName, wordsAfterOptions } from "./parts.js";
import { OPTIONS_WITH_VALUE } from "./defaults.js";
import type {
  CommandDetectorInput,
  CommandGuardOptions,
  NormalizedCommandGuardOptions
} from "./types.js";

export function normalizeOptions(options?: CommandGuardOptions): NormalizedCommandGuardOptions {
  return {
    extraSensitivePaths: options?.extraSensitivePaths ?? [],
    extraInfraCommands: options?.extraInfraCommands ?? [],
    commandMappings: options?.commandMappings ?? [],
    extraDetectors: options?.extraDetectors ?? []
  };
}

export function describePart(
  { argv, isPiped }: CommandPart,
  options: NormalizedCommandGuardOptions
): CommandDetectorInput {
  return {
    executable: programName(argv[0]),
    subcommand: findSubcommand(argv),
    command: argv.join(" "),
    argv,
    isPiped,
    options
  };
}

/** For programs whose options are known, the subcommand can stand behind them, as in `git -C web push`. */
function findSubcommand(argv: readonly string[]): string {
  const [first = ""] =
    entryOf(OPTIONS_WITH_VALUE, programName(argv[0])) === undefined ? [] : wordsAfterOptions(argv);
  return first === "" ? (argv[1] ?? "") : first;
}
