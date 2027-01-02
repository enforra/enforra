import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadPolicyCasesFile, runPolicyTestsFromFiles } from "../src/index.js";

const policy = `version: 1
policies:
  - { id: stop, match: { tool: refund }, decision: block }
`;
const cases = `version: 1
cases:
  - name: a refund is stopped
    input: { agent: support, tool: refund, args: {} }
    expect: { decision: block }
`;

async function write(policySource: string, casesSource: string): Promise<[string, string]> {
  const dir = await mkdtemp(join(tmpdir(), "enforra-files-"));
  const paths: [string, string] = [join(dir, "policy.yaml"), join(dir, "policy-cases.yaml")];
  await writeFile(paths[0], policySource, "utf8");
  await writeFile(paths[1], casesSource, "utf8");
  return paths;
}

it("says that the test cases have the mistakes, one on each line", async () => {
  const [, path] = await write(
    policy,
    cases.replace("agent: support, ", "").replace("name:", "nam:")
  );
  const error = await loadPolicyCasesFile(path).catch((problem: Error) => problem);

  expect(error).toBeInstanceOf(Error);
  const { message, cause } = error as Error;
  expect(cause).toBeUndefined();
  expect(message.split("\n")).toEqual([
    `${path} has mistakes:`,
    expect.stringMatching(/^ {2}cases\[0\]\.name: /),
    expect.stringMatching(/^ {2}cases\[0\]\.input\.agent: /),
    '  cases[0]: Unrecognized key: "nam"'
  ]);
});

it("says which of the two files is no valid YAML", async () => {
  const [policyPath, casesPath] = await write(policy, `${cases}  - name: a: b\n`);
  await expect(runPolicyTestsFromFiles(policyPath, casesPath)).rejects.toThrow(`${casesPath}: `);

  const broken = await write(`${policy}  - id: a: b\n`, cases);
  await expect(runPolicyTestsFromFiles(...broken)).rejects.toThrow(`${broken[0]}: `);
});
