import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  createLocalAuditLogger,
  redactErrorMessage,
  redactPayload,
  REDACTED_VALUE,
  verifyAuditLog
} from "../src/index.js";

const anEvent = {
  agent: "support",
  tool: "stripe.refund",
  decision: "allow",
  status: "executed",
  args: { amount: 20 }
} as const;

describe("local-audit", () => {
  it("creates the audit file and appends an event", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath);

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      matchedPolicyId: "allow-small-refunds",
      status: "executed",
      args: { amount: 20 }
    });

    const contents = await readFile(auditPath, "utf8");
    const lines = contents.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      argsRedacted: { amount: 20 }
    });
  });

  it("stays in its folder when the program goes to another one", async () => {
    const before = process.cwd();
    const [first = "", second = ""] = await Promise.all(
      ["first-", "second-"].map((name) => mkdtemp(join(tmpdir(), `enforra-${name}`)))
    );
    const event = {
      agent: "a",
      tool: "t",
      decision: "allow",
      status: "executed",
      args: {}
    } as const;

    try {
      process.chdir(first);
      const logger = createLocalAuditLogger("logs/audit.jsonl");
      await logger.append(event);
      process.chdir(second);
      await logger.append(event);
    } finally {
      process.chdir(before);
    }

    expect(
      (await readFile(join(first, "logs/audit.jsonl"), "utf8")).trim().split("\n")
    ).toHaveLength(2);
  });

  it("redacts nested secrets", () => {
    expect(
      redactPayload({
        customerId: "cus_123",
        auth: {
          token: "secret-token",
          password: "pw"
        }
      })
    ).toEqual({
      customerId: "cus_123",
      auth: {
        token: REDACTED_VALUE,
        password: REDACTED_VALUE
      }
    });
  });

  it("redacts secrets inside arrays", () => {
    expect(
      redactPayload({
        recipients: [
          { email: "user@example.com", apiKey: "key" },
          { email: "admin@example.com", privateKey: "private" }
        ]
      })
    ).toEqual({
      recipients: [
        { email: "user@example.com", apiKey: REDACTED_VALUE },
        { email: "admin@example.com", privateKey: REDACTED_VALUE }
      ]
    });
  });

  it("redacts secret keys case-insensitively and across common key formats", () => {
    expect(
      redactPayload({
        Authorization: "Bearer abc",
        access_token: "access",
        refresh_token: "refresh",
        client_secret: "client",
        set_cookie: "cookie",
        private_key: "private",
        nestedApiKeyValue: "nested",
        serviceToken: "token",
        normal: "visible"
      })
    ).toEqual({
      Authorization: REDACTED_VALUE,
      access_token: REDACTED_VALUE,
      refresh_token: REDACTED_VALUE,
      client_secret: REDACTED_VALUE,
      set_cookie: REDACTED_VALUE,
      private_key: REDACTED_VALUE,
      nestedApiKeyValue: REDACTED_VALUE,
      serviceToken: REDACTED_VALUE,
      normal: "visible"
    });
  });

  it("redacts common secret patterns in error messages", () => {
    const redacted = redactErrorMessage(
      "request failed Authorization=Bearer abc token=tok_123 api_key=key_123 apikey=key_456 password=pw secret=s1 key sk_live_123"
    );

    expect(redacted).toContain(`Authorization=${REDACTED_VALUE}`);
    expect(redacted).toContain(`token=${REDACTED_VALUE}`);
    expect(redacted).toContain(`api_key=${REDACTED_VALUE}`);
    expect(redacted).toContain(`apikey=${REDACTED_VALUE}`);
    expect(redacted).toContain(`password=${REDACTED_VALUE}`);
    expect(redacted).toContain(`secret=${REDACTED_VALUE}`);
    expect(redacted).not.toContain("Bearer abc");
    expect(redacted).not.toContain("tok_123");
    expect(redacted).not.toContain("key_123");
    expect(redacted).not.toContain("key_456");
    expect(redacted).not.toContain("sk_live_123");
  });

  it("redacts audit event error messages before writing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath);

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "failed",
      args: { amount: 20 },
      error: "failed with Bearer abc and password=pw"
    });

    const contents = await readFile(auditPath, "utf8");
    expect(contents).toContain(REDACTED_VALUE);
    expect(contents).not.toContain("Bearer abc");
    expect(contents).not.toContain("password=pw");
  });

  it("keeps normal fields visible", () => {
    expect(
      redactPayload({
        amount: 20,
        customerId: "cus_123",
        metadata: { reason: "duplicate charge" }
      })
    ).toEqual({
      amount: 20,
      customerId: "cus_123",
      metadata: { reason: "duplicate charge" }
    });
  });

  it("keeps every event whole when an agent writes large files at the same time", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "enforra-audit-")), "audit.jsonl");
    const logger = createLocalAuditLogger(path);
    const files = Array.from({ length: 10 }, (_, index) => String(index).repeat(600_000));

    await Promise.all(
      files.map((content) =>
        logger.append({
          agent: "coding-agent",
          tool: "file.write",
          decision: "allow",
          status: "executed",
          args: { content }
        })
      )
    );

    const events = (await readFile(path, "utf8")).trim().split("\n");
    expect(events.map((line) => JSON.parse(line).argsRedacted.content).sort()).toEqual(files);
  });

  it("begins a new line after one that was cut off", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "enforra-")), "audit.jsonl");
    const broken = '{"id":"half an ev';
    await writeFile(path, `{"id":"whole"}\n${broken}`, "utf8");

    const logger = createLocalAuditLogger(path);
    const first = await logger.append(anEvent);
    const second = await logger.append(anEvent);

    expect(await readFile(path, "utf8")).toBe(
      `{"id":"whole"}\n${broken}\n${JSON.stringify(first)}\n${JSON.stringify(second)}\n`
    );
  });

  it("begins only one new line when many tools are called at the same time", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "enforra-")), "audit.jsonl");
    await writeFile(path, '{"id":"half an ev', "utf8");

    // Two clients of one program can write to the same file.
    const loggers = [createLocalAuditLogger(path), createLocalAuditLogger(path)];
    const events = await Promise.all(
      Array.from({ length: 40 }, (_, index) => loggers[index % 2]!.append(anEvent))
    );

    const [broken, ...lines] = (await readFile(path, "utf8")).split("\n");
    expect(broken).toBe('{"id":"half an ev');
    expect(lines.pop()).toBe("");
    expect(lines.map((line) => JSON.parse(line).id).sort()).toEqual(
      events.map(({ id }) => id).sort()
    );
  });

  it("adds nothing else to a log that is whole, empty or not there yet", async () => {
    const folder = await mkdtemp(join(tmpdir(), "enforra-"));
    for (const [name, before] of [
      ["whole.jsonl", '{"id":"whole"}\n'],
      ["empty.jsonl", ""],
      ["new.jsonl", undefined]
    ] as const) {
      const path = join(folder, name);
      if (before !== undefined) {
        await writeFile(path, before, "utf8");
      }
      const logger = createLocalAuditLogger(path);
      const events = [await logger.append(anEvent), await logger.append(anEvent)];
      expect(await readFile(path, "utf8"), name).toBe(
        (before ?? "") + events.map((event) => `${JSON.stringify(event)}\n`).join("")
      );
    }
  });

  it("looks again after an event that could not be written", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "enforra-")), "audit.jsonl");
    const logger = createLocalAuditLogger(path);
    await logger.append(anEvent);
    await rm(path);
    await mkdir(path);
    await expect(logger.append(anEvent)).rejects.toThrow();
    await rm(path, { recursive: true });
    await writeFile(path, '{"id":"half an ev', "utf8");

    const event = await logger.append(anEvent);
    expect(await readFile(path, "utf8")).toBe(`{"id":"half an ev\n${JSON.stringify(event)}\n`);
  });

  it("does not add integrity metadata by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath);

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    const contents = await readFile(auditPath, "utf8");
    const event = JSON.parse(contents.trim()) as Record<string, unknown>;
    expect(event.integrity).toBeUndefined();
  });

  it("writes hash-chain integrity metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });

    const first = await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "decision_logged",
      args: { amount: 20 }
    });

    const second = await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    expect(first.integrity).toMatchObject({
      algorithm: "sha256",
      previousHash: null
    });
    expect(first.integrity?.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(second.integrity?.previousHash).toBe(first.integrity?.hash);
    expect(second.integrity?.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("verifies an untouched hash-chain audit log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "decision_logged",
      args: { amount: 20 }
    });
    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    await expect(verifyAuditLog(auditPath)).resolves.toEqual({
      valid: true,
      eventsChecked: 2
    });
  });

  it("detects modified audit event content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    const line = (await readFile(auditPath, "utf8")).trim();
    const event = JSON.parse(line) as { argsRedacted: { amount: number } };
    event.argsRedacted.amount = 999;
    await writeFile(auditPath, `${JSON.stringify(event)}\n`, "utf8");

    await expect(verifyAuditLog(auditPath)).resolves.toMatchObject({
      valid: false,
      eventsChecked: 0,
      firstInvalidLine: 1,
      reason: "audit event hash mismatch"
    });
  });

  it("detects a broken previousHash value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditPath = join(dir, ".enforra", "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath, { integrity: "hash_chain" });

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "decision_logged",
      args: { amount: 20 }
    });
    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    const lines = (await readFile(auditPath, "utf8")).trim().split("\n");
    const secondEvent = JSON.parse(lines[1] ?? "{}") as {
      integrity: { previousHash: string };
    };
    secondEvent.integrity.previousHash = "0".repeat(64);
    lines[1] = JSON.stringify(secondEvent);
    await writeFile(auditPath, `${lines.join("\n")}\n`, "utf8");

    await expect(verifyAuditLog(auditPath)).resolves.toMatchObject({
      valid: false,
      eventsChecked: 1,
      firstInvalidLine: 2,
      reason: "broken hash chain"
    });
  });

  it("detects invalid JSON lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditDir = join(dir, ".enforra");
    await mkdir(auditDir, { recursive: true });
    const auditPath = join(auditDir, "audit.jsonl");
    await writeFile(auditPath, "{not-json}\n", "utf8");

    await expect(verifyAuditLog(auditPath)).resolves.toMatchObject({
      valid: false,
      eventsChecked: 0,
      firstInvalidLine: 1,
      reason: "invalid JSON line"
    });
  });

  it("does not call a log valid that somebody has emptied", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "enforra-empty-")), "audit.jsonl");
    await writeFile(file, "\n");
    expect(await verifyAuditLog(file)).toEqual({
      valid: false,
      eventsChecked: 0,
      reason: "audit log is empty"
    });
  });

  it("reports non-hash-chain logs as missing integrity metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enforra-audit-"));
    const auditDir = join(dir, ".enforra");
    await mkdir(auditDir, { recursive: true });
    const auditPath = join(auditDir, "audit.jsonl");
    const logger = createLocalAuditLogger(auditPath);

    await logger.append({
      agent: "support-agent",
      tool: "stripe.refund",
      decision: "allow",
      status: "executed",
      args: { amount: 20 }
    });

    await expect(verifyAuditLog(auditPath)).resolves.toMatchObject({
      valid: false,
      eventsChecked: 0,
      firstInvalidLine: 1,
      reason: "audit log does not contain integrity metadata"
    });
  });
});
