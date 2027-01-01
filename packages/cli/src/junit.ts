import type { PolicyTestRunResult } from "@enforra/policy-simulator";

/** Keep XML 1.0 characters and preserve whitespace that XML readers normalize in attributes. */
function attribute(value: string): string {
  return value
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#9;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\r", "&#13;");
}

export function formatJUnit({ results }: PolicyTestRunResult): string {
  const failures = results.filter((result) => !result.passed).length;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<testsuites>",
    `  <testsuite name="Enforra policy tests" tests="${results.length}" failures="${failures}">`
  ];

  for (const { input, name, passed, errors } of results) {
    const start = `    <testcase classname="${attribute(input.tool)}" name="${attribute(name)}"`;
    if (passed) {
      lines.push(`${start}/>`);
    } else {
      lines.push(
        `${start}>`,
        `      <failure message="${attribute(errors.join("\n"))}"/>`,
        "    </testcase>"
      );
    }
  }
  return [...lines, "  </testsuite>", "</testsuites>", ""].join("\n");
}
