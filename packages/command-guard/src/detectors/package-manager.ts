import {
  ECOSYSTEM_PACKAGE_MANAGERS,
  PACKAGE_EXECUTION_SUBCOMMANDS,
  PACKAGE_INSTALL_SUBCOMMANDS,
  PACKAGE_MANAGER_EXECUTABLES,
  PACKAGE_MUTATION_SUBCOMMANDS,
  PACKAGE_RUNNER_EXECUTABLES
} from "../defaults.js";
import { wordsAfterOptions } from "../parts.js";
import type { CommandDetector, CommandDetectorResult, CommandSignal } from "../types.js";

export const packageManagerDetector: CommandDetector = (input) => {
  const { executable, subcommand, argv } = input;

  if (executable === "uvx") {
    return buildPackageExecResult();
  }

  if (executable === "python" || executable === "python3") {
    const words = wordsAfterOptions(argv);
    if (argv.includes("-m") && words[0] === "pip") {
      return classifyEcosystemPackageManager("pip", words.slice(1));
    }
    return null;
  }

  if (Object.hasOwn(ECOSYSTEM_PACKAGE_MANAGERS, executable)) {
    return classifyEcosystemPackageManager(executable, wordsAfterOptions(argv));
  }

  if (/^pip3\.\d+$/.test(executable)) {
    return classifyEcosystemPackageManager("pip", wordsAfterOptions(argv));
  }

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

function classifyEcosystemPackageManager(
  executable: string,
  words: string[]
): CommandDetectorResult | null {
  const entry = ECOSYSTEM_PACKAGE_MANAGERS[executable];
  if (!entry || words.length === 0) {
    return null;
  }

  const oneWord = words[0];
  if (!oneWord) {
    return null;
  }
  const twoWords = words.length >= 2 ? `${words[0]} ${words[1]}` : "";

  if (entry.installs.includes(twoWords) || entry.installs.includes(oneWord)) {
    return {
      tool: "package.install",
      category: "package_manager",
      signals: ["package_install", "package_mutation", "network_download"],
      suggestedRisk: "medium",
      matchedDetectors: ["package_manager"]
    };
  }

  if (entry.mutations.includes(twoWords) || entry.mutations.includes(oneWord)) {
    return {
      tool: "package.install",
      category: "package_manager",
      signals: ["package_mutation"],
      suggestedRisk: "medium",
      matchedDetectors: ["package_manager"]
    };
  }

  if (entry.executes && (entry.executes.includes(twoWords) || entry.executes.includes(oneWord))) {
    return buildPackageExecResult();
  }

  return null;
}

function buildPackageExecResult(): CommandDetectorResult {
  return {
    tool: "package.exec",
    category: "package_execution",
    signals: ["package_execution", "network_download", "code_execution"],
    suggestedRisk: "medium",
    matchedDetectors: ["package_manager"]
  };
}

/** Without a subcommand, yarn installs everything. */
function isPlainYarn(argv: string[], executable: string): boolean {
  const asksForText = argv.some((word) => ["--version", "-v", "--help", "-h"].includes(word));
  return executable === "yarn" && wordsAfterOptions(argv).length === 0 && !asksForText;
}
