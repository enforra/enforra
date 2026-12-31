/** One line for each mistake in a file, such as `policies[0].match.tool: ...`, and not the raw data of the validation. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const issues = "issues" in error && Array.isArray(error.issues) ? error.issues : [];
  const lines = issues
    .filter(isIssue)
    .map(({ path, message }) => `  ${formatPath(path)}: ${message}`);
  return lines.length === 0 ? error.message : ["The file has mistakes:", ...lines].join("\n");
}

function isIssue(issue: unknown): issue is { path: unknown[]; message: string } {
  return (
    typeof issue === "object" &&
    issue !== null &&
    "path" in issue &&
    Array.isArray(issue.path) &&
    "message" in issue &&
    typeof issue.message === "string"
  );
}

function formatPath(path: unknown[]): string {
  const text = path
    .map((step) => (typeof step === "number" ? `[${step}]` : `.${String(step)}`))
    .join("");
  return text.replace(/^\./, "") || "file";
}
