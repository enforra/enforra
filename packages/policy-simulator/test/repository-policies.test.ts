import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePolicyYaml } from "@enforra/policy-core";
import { describe, expect, it } from "vitest";
import { parsePolicyCasesYaml, runPolicyTests, runPolicyTestsFromFiles } from "../src/index.js";

// What people copy out of this repository has to load, and to decide what its description says.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const yamlFiles = ["policies", "policy-packs", "examples", "templates"].flatMap((folder) =>
  findFiles(join(root, folder), /\.yaml$/)
);
const casesFiles = yamlFiles.filter((path) => /cases\.yaml$/.test(path));
const policyFiles = yamlFiles.filter((path) => !casesFiles.includes(path));
const documents = [
  join(root, "README.md"),
  ...["docs", "packages", "policy-packs", "examples", "templates"].flatMap((folder) =>
    findFiles(join(root, folder), /\.md$/)
  )
];

/** `x.yaml` with `x.cases.yaml`, `policy.yaml` with `policy-cases.yaml`, and the pairs in package.json. */
const pairs = [
  ...casesFiles
    .map((cases) => [
      cases.replace(/\.cases\.yaml$/, ".yaml").replace(/-cases\.yaml$/, ".yaml"),
      cases
    ])
    .filter(([policy = ""]) => existsSync(policy)),
  ...[
    ...readFileSync(join(root, "package.json"), "utf8").matchAll(
      /--policy (\S+) --cases ([^\s"]+)/g
    )
  ].map(([, policy = "", cases = ""]) => [join(root, policy), join(root, cases)])
].map(([policy = "", cases = ""]) => ({ policy, cases, name: relative(root, cases) }));

describe("policies in this repository", () => {
  it.each(policyFiles.map((path) => [relative(root, path), path]))("%s loads", (_name, path) => {
    expect(() => parsePolicyYaml(readFileSync(path, "utf8"))).not.toThrow();
  });

  it.each(pairs)("$name passes", async ({ policy, cases }) => {
    const { results } = await runPolicyTestsFromFiles(policy, cases);

    expect(
      results.flatMap(({ name, errors }) => errors.map((error) => `${name}: ${error}`))
    ).toEqual([]);
  });

  it.each(pairs)("$name reaches every rule", async ({ policy, cases }) => {
    const { results } = await runPolicyTestsFromFiles(policy, cases);
    const reached = results.map(({ actualMatchedPolicyId }) => actualMatchedPolicyId);
    const { policies } = parsePolicyYaml(readFileSync(policy, "utf8"));

    expect(policies.map(({ id }) => id).filter((id) => !reached.includes(id))).toEqual([]);
  });

  it("all have test cases, and all test cases have a policy", () => {
    const tested = new Set(pairs.map(({ policy }) => policy));

    expect(policyFiles.length).toBeGreaterThan(20);
    expect(
      policyFiles.filter((path) => !tested.has(path)).map((path) => relative(root, path))
    ).toEqual([]);
    expect(casesFiles.filter((path) => !pairs.some(({ cases }) => cases === path))).toEqual([]);
  });
});

describe("policies in the documents", () => {
  const printed = documents.flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(/^```ya?ml\n([\s\S]*?)^```/gm)]
      .map(([, source = ""]) => asPolicyFile(source))
      .filter((source) => source !== undefined)
      .map((source): [string, string] => [relative(root, path), source])
  );

  it("are found", () => {
    expect(printed.length).toBeGreaterThan(10);
  });

  it.each(printed)("%s shows one that loads", (_path, source) => {
    expect(() => parsePolicyYaml(source)).not.toThrow();
  });
});

describe("docs/policy-recipes.md", () => {
  const recipes = readFileSync(join(root, "docs/policy-recipes.md"), "utf8")
    .split(/^## /m)
    .slice(1)
    .map((recipe): [string, string[]] => [
      recipe.slice(0, recipe.indexOf("\n")),
      [...recipe.matchAll(/^```yaml\n([\s\S]*?)^```/gm)].map(([, source = ""]) =>
        source.startsWith("version: 1") ? source : `version: 1\n${source}`
      )
    ]);

  it("has eleven recipes", () => {
    expect(recipes).toHaveLength(11);
  });

  it.each(recipes)("%s", (_title, blocks) => {
    expect(blocks).toHaveLength(2);
    const [policy = "", cases = ""] = blocks;
    const { results, untestedPolicyIds } = runPolicyTests(
      parsePolicyYaml(policy),
      parsePolicyCasesYaml(cases)
    );

    expect(
      results.flatMap(({ name, errors }) => errors.map((error) => `${name}: ${error}`))
    ).toEqual([]);
    // In one recipe, a rule is switched off by another one. That is the point of it.
    expect(untestedPolicyIds.filter((id) => id !== "allow-emails")).toEqual([]);
    // One call that the rules are about, and one that ends in another way.
    expect(
      new Set(results.map(({ actualMatchedPolicyId }) => actualMatchedPolicyId)).size
    ).toBeGreaterThan(1);
  });
});

/** Guides also show single rules, and the list of rules alone. */
function asPolicyFile(source: string): string | undefined {
  if (/^version: 1$/m.test(source) && /^policies:/m.test(source)) {
    return source;
  }
  if (/^policies:/.test(source)) {
    return `version: 1\n${source}`;
  }
  return /^- id:/.test(source)
    ? `version: 1\npolicies:\n${source.replace(/^/gm, "  ")}`
    : undefined;
}

function findFiles(folder: string, name: RegExp): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "dist", ".enforra"].includes(entry.name) ? [] : findFiles(path, name);
    }
    return name.test(entry.name) ? [path] : [];
  });
}
