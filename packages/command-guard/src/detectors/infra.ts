import {
  DEFAULT_INFRA_COMMANDS,
  INFRA_DELETE_OPERATIONS,
  INFRA_OPERATIONS_OF,
  INFRA_READ_OPERATIONS,
  INFRA_WRITE_OPERATIONS
} from "../defaults.js";
import { entryOf, programName, wordsAfterOptions } from "../parts.js";
import type { CommandDetector, CommandSignal } from "../types.js";

export const infraDetector: CommandDetector = (input) => {
  const { executable, argv, options } = input;

  if (![...DEFAULT_INFRA_COMMANDS, ...options.extraInfraCommands].includes(executable)) {
    return null;
  }

  const operation = findChange(argv, {
    // The first word of `aws deploy list-deployments` is a service, and the operation can have several words.
    skipsFirst: executable === "aws",
    hasLongNames: executable === "aws" || options.extraInfraCommands.includes(executable)
  });
  const signals: CommandSignal[] =
    operation === undefined ? ["infra_tool"] : ["infra_tool", operation];

  return {
    tool: "infra.exec",
    category: "infrastructure_access",
    signals,
    suggestedRisk: operation === undefined ? "medium" : "high",
    matchedDetectors: ["infra"]
  };
};

/** The first operation decides. What comes after one that only reads are names: `kubectl get deploy` deploys nothing. */
function findChange(
  argv: string[],
  { skipsFirst, hasLongNames }: { skipsFirst: boolean; hasLongNames: boolean }
): "delete_operation" | "write_operation" | undefined {
  // As in `aws s3 sync dist s3://bucket --delete` and `terraform apply -destroy`.
  const deletesByOption = argv.some((word) => /^--?(?:delete|destroy)/.test(word));
  const { deletes = [], writes = [] } = entryOf(INFRA_OPERATIONS_OF, programName(argv[0])) ?? {};
  const words = wordsAfterOptions(argv)
    .slice(skipsFirst ? 1 : 0)
    .flatMap((word) => word.split(/\s+/))
    .map((word) => word.replace(/^['"]+|['";]+$/g, ""));

  for (const word of words) {
    // "delete" in "delete-bucket"
    const operation = hasLongNames ? (word.split("-")[0] ?? "") : word;
    if ([...INFRA_DELETE_OPERATIONS, ...deletes].includes(operation)) return "delete_operation";
    if ([...INFRA_WRITE_OPERATIONS, ...writes].includes(operation)) {
      return deletesByOption ? "delete_operation" : "write_operation";
    }
    if (INFRA_READ_OPERATIONS.includes(operation)) return undefined;
  }
  return deletesByOption ? "delete_operation" : undefined;
}
