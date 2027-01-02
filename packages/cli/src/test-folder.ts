import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runPolicyTestsFromFiles } from "@enforra/policy-simulator";
import { describeError } from "./errors.js";
import type { JUnitReport } from "./junit.js";
import { printable } from "./printable.js";

interface Group {
  policies: string[];
  cases: string[];
}

async function findGroups(folder: string): Promise<Map<string, Group>> {
  const entries = await readdir(folder, { withFileTypes: true });
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    if (entry.isDirectory() || !/\.ya?ml$/i.test(entry.name)) continue;
    const stem = entry.name.replace(/\.ya?ml$/i, "");
    const key = stem.replace(/[.-]cases$/, "");
    const group: Group = groups.get(key) ?? { policies: [], cases: [] };
    if (key === stem) group.policies.push(entry.name);
    else group.cases.push(entry.name);
    groups.set(key, group);
  }
  return groups;
}

export async function runTestFolder(
  folder: string,
  stdout: Pick<typeof console, "log">,
  report?: JUnitReport
): Promise<number> {
  const groups = await findGroups(folder);
  const inputs: string[] = [];
  function fail(name: string, reason: string): void {
    stdout.log(`FAIL  ${printable(name)}: ${reason}`);
    report?.addFailure(name, reason);
  }

  let total = 0;
  let passed = 0;
  let orphans = 0;

  for (const [, { policies, cases }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (report) {
      for (const name of [...policies, ...cases]) inputs.push(join(folder, name));
    }
    total += policies.length;
    if (policies.length === 0) {
      for (const name of cases) fail(name, "no matching policy");
      orphans += cases.length;
      continue;
    }
    if (cases.length === 0) {
      for (const name of policies) fail(name, "no test cases");
      continue;
    }
    if (policies.length > 1 || cases.length > 1) {
      const names = [...policies, ...cases].sort().map(printable).join(", ");
      const reason = `ambiguous policy and test cases: ${names}`;
      stdout.log(`FAIL  ${reason}`);
      for (const name of policies) report?.addFailure(name, reason);
      continue;
    }
    if (await testPair(folder, policies[0]!, cases[0]!, stdout, report)) passed++;
  }

  if (total === 0) {
    stdout.log(`No policies found in ${printable(folder)}`);
    if (!orphans) report?.addFailure("Enforra policy tests", "No policies found in folder");
  } else stdout.log(`\n${passed} of ${total} ${total === 1 ? "policy" : "policies"} passed`);
  if (orphans) stdout.log(`Unmatched case files: ${orphans}`);
  await report?.write(inputs);
  return total > 0 && passed === total && orphans === 0 ? 0 : 1;
}

async function testPair(
  folder: string,
  policy: string,
  cases: string,
  stdout: Pick<typeof console, "log">,
  report?: JUnitReport
): Promise<boolean> {
  const name = printable(policy);
  try {
    const run = await runPolicyTestsFromFiles(join(folder, policy), join(folder, cases));
    report?.addSuite(policy, run);
    const count = run.results.length;
    stdout.log(
      `${run.passed ? "PASS" : "FAIL"}  ${name}: ${count} ${count === 1 ? "case" : "cases"}`
    );
    for (const result of run.results) {
      for (const error of result.errors) {
        stdout.log(`  ${printable(result.name)}: ${printable(error)}`);
      }
    }
    return run.passed;
  } catch (error) {
    // Line by line: our own line breaks are no odd characters of a file.
    const reason = describeError(error).split("\n").map(printable).join("\n");
    stdout.log(`FAIL  ${name}: ${reason}`);
    // Parser errors can include source lines. Keep those out of shared reports.
    report?.addFailure(policy, `Could not load ${policy} or ${cases}`);
    return false;
  }
}
