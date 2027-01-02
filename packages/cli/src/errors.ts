/** The message, and which of several files it is about. What is wrong in a policy or its cases, their message says itself. */
export function describeError(error: unknown, command?: string): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const file = "file" in error && typeof error.file === "string" ? error.file : null;
  if ("code" in error && error.code === "ENOENT") {
    if (
      (command === "lint" || command === "explain") &&
      "path" in error &&
      typeof error.path === "string"
    ) {
      return `There is no file ${error.path}. "npx @enforra/cli init" makes a policy, and --policy names another.`;
    }
    if (file)
      return `There is no file ${file}. "npx @enforra/cli init" makes a policy and its test cases, and --policy and --cases name others.`;
  }
  return file && !error.message.includes(file) ? `${file}: ${error.message}` : error.message;
}
