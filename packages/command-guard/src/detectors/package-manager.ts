import {
  ECOSYSTEM_PACKAGE_MANAGERS,
  OPTIONS_WITH_VALUE,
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
    // `uvx --help` starts nothing. Behind the name of a package, `--help` belongs to the package, and that runs.
    return wordsAfterOptions(argv).length > 0
      ? buildPackageExecResult()
      : {
          tool: "package.exec",
          category: "package_metadata",
          signals: [],
          suggestedRisk: "low",
          matchedDetectors: ["package_manager"]
        };
  }

  if (executable === "python" || executable === "python3") {
    if (isPythonModulePip(argv)) {
      const words = wordsAfterOptions(argv);
      const pipWords = wordsAfterOptions(["pip", ...words.slice(1)]);
      return classifyEcosystemPackageManager("pip", pipWords);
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

/** Checks whether `-m pip` appears in Python's interpreter options before the script or `--`. */
function isPythonModulePip(argv: string[]): boolean {
  const optionsWithValue = OPTIONS_WITH_VALUE.python ?? [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token || token === "--") {
      return false;
    }
    // Python takes short options together, as in `python -Im pip`.
    if (/^-[a-zA-Z]*m$/.test(token)) {
      return argv[i + 1] === "pip";
    }
    if (token.startsWith("-")) {
      if (optionsWithValue.includes(token)) {
        i++;
      }
      continue;
    }
    return false;
  }
  return false;
}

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

  // Skip options (and their values) between a namespace like `uv pip` and the operation.
  const restWords = wordsAfterOptions([executable, ...words.slice(1)]);
  const twoWords = restWords[0] ? `${oneWord} ${restWords[0]}` : "";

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
