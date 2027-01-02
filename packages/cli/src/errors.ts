/** The message, and which of several files it is about. What is wrong in a policy or its cases, their message says itself. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const file = "file" in error && typeof error.file === "string" ? error.file : null;
  if (file && "code" in error && error.code === "ENOENT")
    return `There is no file ${file}. "npx @enforra/cli init" makes a policy and its test cases, and --policy and --cases name others.`;
  return file && !error.message.includes(file) ? `${file}: ${error.message}` : error.message;
}
