import {
  PACKAGE_EXECUTION_SUBCOMMANDS,
  PACKAGE_INSTALL_SUBCOMMANDS,
  PACKAGE_MANAGER_EXECUTABLES,
  PACKAGE_MUTATION_SUBCOMMANDS,
  PACKAGE_RUNNER_EXECUTABLES
} from "../defaults.js";
import { wordsAfterOptions } from "../parts.js";
import type { CommandDetector, CommandSignal } from "../types.js";

export const packageManagerDetector: CommandDetector = (input) => {
  const { executable, subcommand, argv } = input;

  if (!PACKAGE_MANAGER_EXECUTABLES.includes(executable)) {
    return null;
  }

  // default to npm.exec / package_metadata / low risk
  let tool = "npm.exec";
  let category = "package_metadata";
  let suggestedRisk: "low" | "medium" | "high" = "low";
  const signals: CommandSignal[] = [];

  const isRunner = PACKAGE_RUNNER_EXECUTABLES.includes(executable);
  const runsPackage = isRunner
    ? wordsAfterOptions(argv).length > 0 || argv.includes("-c") || argv.includes("--call")
    : PACKAGE_EXECUTION_SUBCOMMANDS.includes(subcommand);

  if (
    !isRunner &&
    (PACKAGE_INSTALL_SUBCOMMANDS.includes(subcommand) || isPlainYarn(argv, executable))
  ) {
    tool = "npm.install";
    category = "package_manager";
    signals.push("package_install", "package_mutation", "network_download");
    suggestedRisk = "medium";
  } else if (!isRunner && PACKAGE_MUTATION_SUBCOMMANDS.includes(subcommand)) {
    tool = "npm.install";
    category = "package_manager";
    signals.push("package_mutation");
    suggestedRisk = "medium";
  } else if (runsPackage) {
    category = "package_execution";
    signals.push("package_execution", "network_download", "code_execution");
    suggestedRisk = "medium";
  }

  return {
    tool,
    category,
    signals,
    suggestedRisk,
    matchedDetectors: ["package_manager"]
  };
};

/** Without a subcommand, yarn installs everything. */
function isPlainYarn(argv: string[], executable: string): boolean {
  const asksForText = argv.some((word) => ["--version", "-v", "--help", "-h"].includes(word));
  return executable === "yarn" && wordsAfterOptions(argv).length === 0 && !asksForText;
}
