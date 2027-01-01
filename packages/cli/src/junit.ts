import { stat, writeFile } from "node:fs/promises";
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

export class JUnitReport {
  private readonly lines = ['<?xml version="1.0" encoding="UTF-8"?>', "<testsuites>"];

  constructor(private readonly path: string) {}

  addSuite(name: string, run: PolicyTestRunResult): void {
    const failures = run.results.filter((result) => !result.passed).length;
    this.lines.push(
      `  <testsuite name="${attribute(name)}" tests="${run.results.length}" failures="${failures}">`
    );
    for (const result of run.results) {
      this.addCase(result.input.tool, result.name, result.errors);
    }
    this.lines.push("  </testsuite>");
  }

  /** A policy that cannot run must still be visible in the build's test view. */
  addFailure(name: string, message: string): void {
    this.lines.push(`  <testsuite name="${attribute(name)}" tests="1" failures="1">`);
    this.addCase("Enforra", name, [message]);
    this.lines.push("  </testsuite>");
  }

  private addCase(tool: string, name: string, errors: string[]): void {
    const start = `    <testcase classname="${attribute(tool)}" name="${attribute(name)}"`;
    if (errors.length === 0) {
      this.lines.push(`${start}/>`);
    } else {
      this.lines.push(
        `${start}>`,
        `      <failure message="${attribute(errors.join("\n"))}"/>`,
        "    </testcase>"
      );
    }
  }

  async write(inputs: string[]): Promise<void> {
    const report = await stat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (report) {
      for (const path of inputs) {
        const input = await stat(path);
        if (input.dev === report.dev && input.ino === report.ino) {
          throw new Error("--junit must not overwrite the policy or cases file.");
        }
      }
    }
    await writeFile(this.path, [...this.lines, "</testsuites>", ""].join("\n"), "utf8");
  }
}
