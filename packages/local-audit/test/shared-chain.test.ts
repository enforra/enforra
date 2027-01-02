import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyAuditLog } from "../src/index.js";

const vectors = fileURLToPath(new URL("../../test-vectors/", import.meta.url));

// Python writes `20.0` and `1e-07` where Node.js writes `20` and `1e-7`. Both have to make the same hash of it.
describe.each(["from-python", "from-node", "version-1"])("audit-chain-%s.jsonl", (name) => {
  const path = join(vectors, `audit-chain-${name}.jsonl`);

  it("is valid", async () => {
    const events = (await readFile(path, "utf8")).trim().split("\n").length;
    await expect(verifyAuditLog(path)).resolves.toEqual({ valid: true, eventsChecked: events });
  });

  it("is not valid after a change", async () => {
    const source = await readFile(path, "utf8");
    const changed = source.replace('"amount":20', '"amount":21');
    expect(changed).not.toBe(source);
    const copy = join(await mkdtemp(join(tmpdir(), "enforra-chain-")), "audit.jsonl");
    await writeFile(copy, changed, "utf8");

    await expect(verifyAuditLog(copy)).resolves.toMatchObject({
      valid: false,
      firstInvalidLine: 1,
      reason: "audit event hash mismatch"
    });
  });
});
