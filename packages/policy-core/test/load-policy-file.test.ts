import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { loadPolicyFile, parsePolicyYaml } from "../src/index.js";

let path: string;

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), "enforra-load-")), "policy.yaml");
});

async function errorOf(source: string): Promise<Error> {
  await writeFile(path, source, "utf8");
  return await loadPolicyFile(path).then(
    () => expect.fail("the policy was loaded"),
    (error: Error) => error
  );
}

const wrongFields = `version: 1
policies:
  - id: stop
    match: { tool: "stripe.*" }
    decison: block
    decision: block
`;

describe("loadPolicyFile with a mistake in the file", () => {
  it("names the file and every mistake, one on each line", async () => {
    const error = await errorOf(wrongFields);

    expect(error.message.split("\n").sort()).toEqual(
      [
        `${path} has mistakes:`,
        '  policies[0].match.tool: patterns are not supported: use the exact name, or "*" for all',
        '  policies[0]: Unrecognized key: "decison"'
      ].sort()
    );
  });

  it("keeps the raw data out of what Node.js prints", async () => {
    const error = await errorOf(wrongFields);

    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain("unrecognized_keys");
    expect(() => parsePolicyYaml(wrongFields)).toThrow(
      expect.objectContaining({ issues: expect.any(Array) as unknown })
    );
  });

  it("names the file when it is no valid YAML", async () => {
    const error = await errorOf("version: 1\npolicies:\n  - id: a: b\n");

    expect(error.message.startsWith(`${path}: `)).toBe(true);
    expect(error.message).toContain("line 3");
  });

  it("names the file for a yes without quotes", async () => {
    const error = await errorOf(`version: 1
policies:
  - id: stop
    match: { tool: refund }
    conditions: [{ field: args.urgent, operator: eq, value: yes }]
    decision: block
`);

    expect(error.message.startsWith(`${path}: `)).toBe(true);
    expect(error.message).toContain('line 5: write true, or put "yes" in quotes');
  });

  it("leaves the error of a missing file as it is, with its code", async () => {
    await expect(loadPolicyFile(path)).rejects.toMatchObject({ code: "ENOENT", path });
  });
});
