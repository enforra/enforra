import {
  GIT_READ_SUBCOMMANDS,
  GIT_WRITE_SUBCOMMANDS,
  GIT_NETWORK_READ_SUBCOMMANDS,
  GIT_EXTERNAL_TRANSFER_SUBCOMMANDS
} from "../defaults.js";
import { wordsAfterOptions } from "../parts.js";
import type { CommandDetector, CommandSignal } from "../types.js";

/**
 * Return only the option tokens before `--`, without the values of options that take one. Such a value can stand in the
 * next word, as in `-fde -n`, or in the same one, as in `-fden`.
 */
function optionTokens(args: readonly string[], optionsWithValue: readonly string[] = []): string[] {
  const options: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      break;
    }
    const letters = /^-[a-zA-Z]+/.exec(arg)?.[0] ?? "";
    const at = [...letters].findIndex((letter) => optionsWithValue.includes(`-${letter}`));
    if (at > 0) {
      if (at > 1) {
        options.push(arg.slice(0, at));
      }
      if (at === arg.length - 1) {
        i += 1;
      }
    } else if (optionsWithValue.includes(arg)) {
      i += 1;
    } else if (arg.startsWith("-") && arg !== "-") {
      options.push(arg);
    }
  }
  return options;
}

/**
 * Evaluate the effective state of a boolean flag in argument order,
 * supporting combined short flags (e.g. `-fdx`) and `--no-<flag>` negation.
 */
function hasFlag(options: readonly string[], longFlag: string, shortFlag?: string): boolean {
  const negatedLong = `--no-${longFlag.slice(2)}`;
  let enabled = false;

  for (const arg of options) {
    if (arg === longFlag) {
      enabled = true;
    } else if (arg === negatedLong) {
      enabled = false;
    } else if (shortFlag !== undefined && /^-[a-zA-Z]+$/.test(arg) && arg.includes(shortFlag)) {
      enabled = true;
    }
  }

  return enabled;
}

/** Check whether a git subcommand and its own arguments discard or destroy work. */
function isDestructiveGitCommand(subcommand: string, args: readonly string[]): boolean {
  switch (subcommand) {
    case "reset": {
      const options = optionTokens(args);
      return hasFlag(options, "--hard");
    }

    case "clean": {
      const options = optionTokens(args, ["-e", "--exclude"]);
      const hasForce = hasFlag(options, "--force", "f");
      const hasDryRun = hasFlag(options, "--dry-run", "n");
      return hasForce && !hasDryRun;
    }

    case "push": {
      const options = optionTokens(args, [
        "-o",
        "--push-option",
        "--repo",
        "--receive-pack",
        "--exec"
      ]);
      if (hasFlag(options, "--dry-run", "n")) {
        return false;
      }
      return (
        hasFlag(options, "--force", "f") ||
        options.some((arg) => arg.startsWith("--force-with-lease")) ||
        hasFlag(options, "--delete", "d") ||
        hasFlag(options, "--mirror") ||
        hasFlag(options, "--prune") ||
        args.some((arg) => (arg.startsWith("+") || arg.startsWith(":")) && arg.length > 1)
      );
    }

    case "checkout": {
      const options = optionTokens(args);
      const sepIndex = args.indexOf("--");
      const hasPathAfterSeparator = sepIndex !== -1 && sepIndex < args.length - 1;
      const beforeSep = sepIndex === -1 ? args : args.slice(0, sepIndex);
      return hasFlag(options, "--force", "f") || hasPathAfterSeparator || beforeSep.includes(".");
    }

    case "switch": {
      const options = optionTokens(args);
      return hasFlag(options, "--force", "f") || hasFlag(options, "--discard-changes");
    }

    case "restore": {
      const options = optionTokens(args, ["-s", "--source"]);
      const onlyStaged = hasFlag(options, "--staged", "S") && !hasFlag(options, "--worktree", "W");
      return !onlyStaged;
    }

    case "branch": {
      const options = optionTokens(args);
      const forceDelete =
        options.some((arg) => /^-[a-zA-Z]+$/.test(arg) && arg.includes("D")) ||
        (hasFlag(options, "--delete", "d") && hasFlag(options, "--force", "f"));
      return forceDelete;
    }

    case "tag": {
      const options = optionTokens(args);
      return hasFlag(options, "--delete", "d");
    }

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
