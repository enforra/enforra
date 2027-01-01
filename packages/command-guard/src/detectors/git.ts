import {
  GIT_READ_SUBCOMMANDS,
  GIT_WRITE_SUBCOMMANDS,
  GIT_NETWORK_READ_SUBCOMMANDS,
  GIT_EXTERNAL_TRANSFER_SUBCOMMANDS
} from "../defaults.js";
import { wordsAfterOptions } from "../parts.js";
import type { CommandDetector, CommandSignal } from "../types.js";

/** Split combined short flags like `-fdx` into single-letter checks. */
function hasShortFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => /^-[a-zA-Z]+$/.test(arg) && arg.includes(flag));
}

function hasFlag(args: readonly string[], longFlag: string, shortFlag?: string): boolean {
  return args.includes(longFlag) || (shortFlag !== undefined && hasShortFlag(args, shortFlag));
}

/**
 * The same for an option that makes a command harmless. What stands behind `--`, `-e` or `--exclude` can be a name, and
 * `--no-dry-run` takes a `--dry-run` back. In doubt, the command counts as destructive.
 */
function isSurelyOn(args: readonly string[], longFlag: string, shortFlag: string): boolean {
  const end = args.findIndex((arg) => /^(?:--$|--exclude|-[a-zA-Z]*e)/.test(arg));
  const options = end < 0 ? args : args.slice(0, end);
  return hasFlag(options, longFlag, shortFlag) && !args.includes(longFlag.replace("--", "--no-"));
}

/** Check whether a git subcommand and its own arguments discard or destroy work. */
function isDestructiveGitCommand(subcommand: string, args: readonly string[]): boolean {
  switch (subcommand) {
    case "reset":
      return args.includes("--hard");

    case "clean":
      return hasFlag(args, "--force", "f") && !isSurelyOn(args, "--dry-run", "n");

    case "push":
      return (
        hasFlag(args, "--force", "f") ||
        args.some((arg) => arg.startsWith("--force-with-lease")) ||
        hasFlag(args, "--delete", "d") ||
        args.includes("--mirror") ||
        args.includes("--prune") ||
        args.some((arg) => (arg.startsWith("+") || arg.startsWith(":")) && arg.length > 1)
      );

    case "checkout":
      return hasFlag(args, "--force", "f") || args.includes("--") || args.includes(".");

    case "switch":
      return hasFlag(args, "--force", "f") || args.includes("--discard-changes");

    case "restore": {
      const onlyStaged = isSurelyOn(args, "--staged", "S") && !hasFlag(args, "--worktree", "W");
      return !onlyStaged;
    }

    case "branch":
      return (
        hasShortFlag(args, "D") || (hasFlag(args, "--delete", "d") && hasFlag(args, "--force", "f"))
      );

    case "tag":
      return hasFlag(args, "--delete", "d");

    case "stash": {
      const firstPositional = args.find((arg) => !arg.startsWith("-"));
      return firstPositional === "drop" || firstPositional === "clear";
    }

    default:
      return false;
  }
}

export const gitDetector: CommandDetector = (input) => {
  const { executable, subcommand, argv } = input;

  if (executable !== "git") {
    return null;
  }

  const signals: CommandSignal[] = [];
  let suggestedRisk: "low" | "medium" | "high" = "medium";
  const tool = "git.exec";
  const category = "source_control";

  const words = wordsAfterOptions(argv);
  const cmd = words[0] ?? subcommand;
  const cmdArgs = words.slice(1);
  const isDestructive = isDestructiveGitCommand(cmd, cmdArgs);

  if (GIT_READ_SUBCOMMANDS.includes(cmd)) {
    signals.push("source_control_read");
    if (GIT_NETWORK_READ_SUBCOMMANDS.includes(cmd)) {
      signals.push("network_download");
    }
  } else if (GIT_WRITE_SUBCOMMANDS.includes(cmd)) {
    signals.push("source_control_write");
    if (GIT_EXTERNAL_TRANSFER_SUBCOMMANDS.includes(cmd)) {
      signals.push("external_transfer");
    }
  } else if (!["", "help", "--help", "version", "--version"].includes(cmd)) {
    signals.push("unknown_command");
  }

  if (isDestructive) {
    if (cmd === "checkout" && !signals.includes("source_control_write")) {
      signals.push("source_control_write");
    }
    signals.push("delete_operation");
    suggestedRisk = "high";
  }

  return {
    tool,
    category,
    signals,
    suggestedRisk,
    matchedDetectors: ["git"]
  };
};
