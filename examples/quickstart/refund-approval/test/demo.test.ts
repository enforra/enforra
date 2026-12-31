import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const demo = fileURLToPath(new URL("../demo.js", import.meta.url));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

/** Runs the demo as a visitor does, and types this answer. */
function runDemo(answer: string): string {
  return execFileSync(process.execPath, [demo], { input: answer, encoding: "utf8" });
}

describe("refund approval demo", () => {
  it("refunds the small amount without a question", () => {
    const [beforeTheQuestion = ""] = runDemo("n\n").split("Approve?");

    expect(beforeTheQuestion).toContain("refund $20\n  Enforra allows it\n  $20 refunded");
  });

  it.each(["y\n", "Y\n", " yes \n", "y"])("refunds the large amount after the answer %j", (yes) => {
    const output = runDemo(yes);

    expect(output).toContain("$5,000 refunded");
    expect(output).not.toContain("Nothing was refunded");
  });

  it.each(["n\n", "\n", "maybe\n", "yesterday\n", ""])(
    "refunds nothing more after the answer %j",
    (no) => {
      const output = runDemo(no);

      expect(output).toContain("Nothing was refunded");
      expect(output).not.toContain("$5,000 refunded");
    }
  );

  it("ends after the answer, although a keyboard never does", async () => {
    const running = spawn(process.execPath, [demo], { stdio: ["pipe", "ignore", "inherit"] });
    try {
      running.stdin.write("n\n");

      await expect(once(running, "exit")).resolves.toEqual([0, null]);
    } finally {
      running.kill();
    }
  });

  it("prints what its README shows", () => {
    const [, shown] = /```text\n\$ node demo\.js\n([\s\S]*?)```/.exec(readme) ?? [];

    // In a terminal, the answer that you type stands behind the question.
    expect(runDemo("n\n").replace("[y/N] ", "[y/N] n\n")).toBe(shown);
  });
});
