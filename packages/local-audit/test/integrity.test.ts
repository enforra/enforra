import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createLocalAuditLogger, verifyAuditLog, type AuditEventInput } from "../src/index.js";

const event = (args: Record<string, unknown>): AuditEventInput => ({
  agent: "support",
  tool: "stripe.refund",
  decision: "allow",
  status: "executed",
  args
});

let path = "";
beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), "enforra-integrity-")), "audit.jsonl");
});

const change = async (from: string, to: string): Promise<void> => {
  const text = await readFile(path, "utf8");
  expect(text).toContain(from);
  await writeFile(path, text.replace(from, to), "utf8");
};

describe("hash chain", () => {
  it("stays whole when an agent calls many tools at the same time", async () => {
    const first = createLocalAuditLogger(path, { integrity: "hash_chain" });
    const second = createLocalAuditLogger(join(path, "..", "audit.jsonl"), {
      integrity: "hash_chain"
    });
    await Promise.all(
      Array.from({ length: 40 }, (_, call) => (call % 2 ? first : second).append(event({ call })))
    );

    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 40 });
  });

  it("goes on after an event that could not be written", async () => {
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    const unreadable = {
      get amount(): number {
        throw new Error("unreadable");
      }
    };
    const [, failed] = await Promise.allSettled([
      logger.append(event({ call: 1 })),
      logger.append(event(unreadable)),
      logger.append(event({ call: 3 }))
    ]);

    expect(failed.status).toBe("rejected");
    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 2 });
  });

  it.each([
    ["a changed argument called hash", '"hash":"aaaa"', '"hash":"bbbb"'],
    ["a changed argument", '"amount":20', '"amount":21'],
    ["an added argument called hash", '"amount":20', '"amount":20,"x":{"hash":1}'],
    ["a removed version", '"version":2,', ""]
  ])("notices %s", async (_, from, to) => {
    await createLocalAuditLogger(path, { integrity: "hash_chain" }).append(
      event({ hash: "aaaa", amount: 20 })
    );
    expect((await verifyAuditLog(path)).valid).toBe(true);
    await change(from, to);

    expect(await verifyAuditLog(path)).toMatchObject({
      valid: false,
      firstInvalidLine: 1,
      reason: "audit event hash mismatch"
    });
  });

  it("holds for dates, large numbers and arguments that contain themselves", async () => {
    const loop: Record<string, unknown> = { at: new Date(0), large: 10n ** 20n };
    loop.self = loop;
    await createLocalAuditLogger(path, { integrity: "hash_chain" }).append(event(loop));

    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 1 });
  });

  it("still verifies a log of an older version, and continues it", async () => {
    // Before version 2, every field called "hash" was left out of the hash, also the ones in the arguments.
    const old = {
      agent: "support",
      argsRedacted: { hash: "aaaa" },
      decision: "allow",
      integrity: { algorithm: "sha256", previousHash: null }
    };
    const hash = createHash("sha256")
      .update(JSON.stringify({ ...old, argsRedacted: {} }))
      .digest("hex");
    await writeFile(
      path,
      `${JSON.stringify({ ...old, integrity: { ...old.integrity, hash } })}\n`,
      "utf8"
    );
    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 1 });

    await createLocalAuditLogger(path, { integrity: "hash_chain" }).append(event({ call: 2 }));
    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 2 });
  });

  it("finds the last event behind long lines and empty lines", async () => {
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    await logger.append(event({ text: "é".repeat(200_000) }));
    await appendFile(path, "\n\r\n", "utf8");
    await logger.append(event({ text: "x".repeat(70_000) }));
    await logger.append(event({ text: "short" }));

    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 3 });
  });

  it("begins a chain in an empty file", async () => {
    await writeFile(path, "\n\n", "utf8");
    await createLocalAuditLogger(path, { integrity: "hash_chain" }).append(event({}));

    expect(await verifyAuditLog(path)).toEqual({ valid: true, eventsChecked: 1 });
  });

  it.each(["", " "])("goes on when the log ends with %j and not with a line break", async (end) => {
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    await logger.append(event({ call: 1 }));
    await writeFile(path, (await readFile(path, "utf8")).trimEnd() + end, "utf8");

    await logger.append(event({ call: 2 }));
    await logger.append(event({ call: 3 }));

    await expect(verifyAuditLog(path)).resolves.toEqual({ valid: true, eventsChecked: 3 });
  });

  it("says what to do when the last line was cut off", async () => {
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    await logger.append(event({}));
    await appendFile(path, '{"id":"half an ev', "utf8");

    await expect(logger.append(event({}))).rejects.toThrow(/not a complete audit event/);
  });

  it("does not get slower with a long log", async () => {
    const line = `${JSON.stringify({ text: "x".repeat(1_000) })}\n`;
    await writeFile(path, line.repeat(30_000), "utf8");
    const logger = createLocalAuditLogger(path, { integrity: "hash_chain" });
    const started = process.cpuUsage();
    for (let call = 0; call < 20; call += 1) {
      await logger.append(event({ call })).catch(() => undefined);
    }

    expect(process.cpuUsage(started).user).toBeLessThan(1_000_000);
  });
});
