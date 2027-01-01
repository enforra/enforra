import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runPolicyTestsFromFiles } from "@enforra/policy-simulator";
import { describeError } from "./errors.js";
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
  stdout: Pick<typeof console, "log">
): Promise<number> {
  const groups = await findGroups(folder);
  let total = 0;
  let passed = 0;
  let orphans = 0;

  for (const [, { policies, cases }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    total += policies.length;
    if (policies.length === 0) {
      for (const name of cases) stdout.log(`FAIL  ${printable(name)}: no matching policy`);
      orphans += cases.length;
      continue;
    }
    if (cases.length === 0) {
      for (const name of policies) stdout.log(`FAIL  ${printable(name)}: no test cases`);
      continue;
    }
    if (policies.length > 1 || cases.length > 1) {
      const names = [...policies, ...cases].sort().map(printable).join(", ");
      stdout.log(`FAIL  ambiguous policy and test cases: ${names}`);
      continue;
    }
    if (await testPair(folder, policies[0]!, cases[0]!, stdout)) passed++;
  }

  if (total === 0) stdout.log(`No policies found in ${printable(folder)}`);
  else stdout.log(`\n${passed} of ${total} ${total === 1 ? "policy" : "policies"} passed`);
  if (orphans) stdout.log(`Unmatched case files: ${orphans}`);
  return total > 0 && passed === total && orphans === 0 ? 0 : 1;
}

async function testPair(
  folder: string,
  policy: string,
  cases: string,
  stdout: Pick<typeof console, "log">
): Promise<boolean> {
  const name = printable(policy);
  try {
    const run = await runPolicyTestsFromFiles(join(folder, policy), join(folder, cases));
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
    stdout.log(`FAIL  ${name}: ${printable(describeError(error))}`);
    return false;
  }
}
