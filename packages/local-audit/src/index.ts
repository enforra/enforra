import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Decision } from "@enforra/policy-core";
import { redactErrorMessage, redactPayload } from "./redaction.js";

export { REDACTED_VALUE, redactErrorMessage, redactPayload } from "./redaction.js";

export const auditStatuses = [
  "decision_logged",
  "executed",
  "blocked",
  "pending_approval",
  "failed",
  "logged"
] as const;

export type AuditStatus = (typeof auditStatuses)[number];

export type AuditIntegrityMode = "none" | "hash_chain";

export interface LocalAuditLoggerOptions {
  integrity?: AuditIntegrityMode;
}

export interface AuditEventIntegrity {
  algorithm: "sha256";
  /** Missing in logs of versions before 2, whose hash left out every field called "hash", also in the arguments. */
  version?: 2;
  previousHash: string | null;
  hash: string;
}

export interface AuditEventInput {
  agent: string;
  tool: string;
  decision: Decision;
  matchedPolicyId?: string;
  status: AuditStatus;
  args: Record<string, unknown>;
  context?: Record<string, unknown>;
  durationMs?: number;
  error?: string;
  enforcement_mode?: "enforce" | "observe";
  observed_decision?: Decision;
  effective_decision?: Decision;
  shadow?: boolean;
  observe_mode?: boolean;
}

export type AuditEvent = {
  id: string;
  timestamp: string;
  agent: string;
  tool: string;
  decision: Decision;
  matchedPolicyId?: string;
  status: AuditStatus;
  argsRedacted: unknown;
  contextRedacted?: unknown;
  durationMs?: number;
  error?: string;
  integrity?: AuditEventIntegrity;
  enforcement_mode?: "enforce" | "observe";
  observed_decision?: Decision;
  effective_decision?: Decision;
  shadow?: boolean;
  observe_mode?: boolean;
};

export interface LocalAuditLogger {
  append(event: AuditEventInput): Promise<AuditEvent>;
}

export interface AuditVerificationResult {
  valid: boolean;
  eventsChecked: number;
  firstInvalidLine?: number;
  reason?: string;
}

export function createLocalAuditLogger(
  auditPath = ".enforra/audit.jsonl",
  options: LocalAuditLoggerOptions = {}
): LocalAuditLogger {
  // Once, and not for every event. An agent can change the folder of the program, and the log must not go with it.
  const path = resolve(auditPath);
  const integrity = options.integrity ?? "none";
  // Until the first event is written, and after one that was not written whole, the file can end in the middle of a line.
  let endsWithLineBreak = false;

  async function addEvent(event: AuditEvent): Promise<AuditEvent> {
    const before = endsWithLineBreak || !(await endsInTheMiddleOfALine(path)) ? "" : "\n";
    endsWithLineBreak = false;
    await writeEvent(path, event, before);
    endsWithLineBreak = true;
    return event;
  }

  return {
    async append(event: AuditEventInput): Promise<AuditEvent> {
      await mkdir(dirname(path), { recursive: true });

      const auditEventBase: AuditEvent = {
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        agent: event.agent,
        tool: event.tool,
        decision: event.decision,
        matchedPolicyId: event.matchedPolicyId,
        status: event.status,
        argsRedacted: redactPayload(event.args),
        contextRedacted: event.context === undefined ? undefined : redactPayload(event.context),
        durationMs: event.durationMs,
        error: event.error === undefined ? undefined : redactErrorMessage(event.error),
        enforcement_mode: event.enforcement_mode,
        observed_decision: event.observed_decision,
        effective_decision: event.effective_decision,
        shadow: event.shadow,
        observe_mode: event.observe_mode
      };

      // Node.js writes an event of more than half a megabyte in several pieces, and two tool calls at the same time
      // would mix them. In a hash chain, both would also name the same event before them.
      return oneAfterTheOther(path, () =>
        integrity === "none" ? addEvent(auditEventBase) : addToHashChain(path, auditEventBase)
      );
    }
  };
}

async function writeEvent(path: string, event: AuditEvent, before = ""): Promise<AuditEvent> {
  await appendFile(path, `${before}${JSON.stringify(event)}\n`, "utf8");
  return event;
}

/** The last write for each file that is still on its way. Also for several loggers that write to the same file. */
const pendingWrites = new Map<string, Promise<unknown>>();

function oneAfterTheOther<T>(file: string, write: () => Promise<T>): Promise<T> {
  const before = pendingWrites.get(file) ?? Promise.resolve();
  const current = before.then(write, write);
  pendingWrites.set(file, current);

  const forget = (): void => {
    if (pendingWrites.get(file) === current) {
      pendingWrites.delete(file);
    }
  };
  current.then(forget, forget);
  return current;
}

export async function verifyAuditLog(path: string): Promise<AuditVerificationResult> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    return {
      valid: false,
      eventsChecked: 0,
      reason: error instanceof Error ? error.message : String(error)
    };
  }

  const lines = contents.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    // Somebody who empties a log must not get a log without a fault.
    return { valid: false, eventsChecked: 0, reason: "audit log is empty" };
  }
  let previousHash: string | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[index] ?? "");
    } catch {
      return {
        valid: false,
        eventsChecked: index,
        firstInvalidLine: lineNumber,
        reason: "invalid JSON line"
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        valid: false,
        eventsChecked: index,
        firstInvalidLine: lineNumber,
        reason: "audit event is not a JSON object"
      };
    }

    const integrity = parsed.integrity;
    if (!isAuditEventIntegrity(integrity)) {
      return {
        valid: false,
        eventsChecked: index,
        firstInvalidLine: lineNumber,
        reason: "audit log does not contain integrity metadata"
      };
    }

    if (integrity.previousHash !== previousHash) {
      return {
        valid: false,
        eventsChecked: index,
        firstInvalidLine: lineNumber,
        reason: "broken hash chain"
      };
    }

    const expectedHash = computeAuditHash(parsed, integrity);
    if (integrity.hash !== expectedHash) {
      return {
        valid: false,
        eventsChecked: index,
        firstInvalidLine: lineNumber,
        reason: "audit event hash mismatch"
      };
    }

    previousHash = integrity.hash;
  }

  return {
    valid: true,
    eventsChecked: lines.length
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True after a loss of power, for example. Reads only the last character, because a log can be very large. */
async function endsInTheMiddleOfALine(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    // A pipe or a device has no end to read, and opening it could wait forever.
    if (!info.isFile() || info.size === 0) {
      return false;
    }
    const file = await open(path, "r");
    try {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(1), 0, 1, info.size - 1);
      return bytesRead === 1 && buffer[0] !== NEWLINE;
    } finally {
      await file.close();
    }
  } catch {
    // Not there yet, or a log that this program may only write to.
    return false;
  }
}

async function addToHashChain(path: string, event: AuditEvent): Promise<AuditEvent> {
  const last = await readLastLine(path);
  const integrity = {
    algorithm: "sha256",
    version: 2,
    previousHash: last && integrityHashOf(last.text, path)
  } as const;

  return writeEvent(
    path,
    { ...event, integrity: { ...integrity, hash: computeAuditHash(event, integrity) } },
    // An editor can take the last line break away. Then the new event would stand on the same line as the last one.
    last && !last.endsWithLineBreak ? "\n" : ""
  );
}

function integrityHashOf(line: string, path: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(
      `the last line of ${path} is not a complete audit event. Move this file away, and a new one begins`
    );
  }
  if (!isPlainObject(parsed) || !isAuditEventIntegrity(parsed.integrity)) {
    throw new Error(
      "existing audit log does not contain integrity metadata: use a new file for the hash chain"
    );
  }

  return parsed.integrity.hash;
}

const TAIL_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/** Reads from the end, so that a long log does not make every tool call slower. Null when there is no event yet. */
async function readLastLine(
  path: string
): Promise<{ text: string; endsWithLineBreak: boolean } | null> {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const { size } = await file.stat();
    for (let length = Math.min(TAIL_BYTES, size); length > 0; length = Math.min(length * 2, size)) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, size - length);
      const tail = buffer.subarray(0, bytesRead);

      let end = tail.length;
      while (end > 0 && (tail[end - 1] ?? 0) <= 0x20) {
        end -= 1; // the line breaks after the last event
      }
      const start = tail.lastIndexOf(NEWLINE, end - 1) + 1;
      if (end > 0 && (start > 0 || length === size)) {
        return {
          text: tail.toString("utf8", start, end),
          endsWithLineBreak: tail[tail.length - 1] === NEWLINE
        };
      }
      if (length === size) {
        return null;
      }
    }
    return null;
  } finally {
    await file.close();
  }
}

function computeAuditHash(
  event: Record<string, unknown>,
  { algorithm, version, previousHash }: Omit<AuditEventIntegrity, "hash">
): string {
  const isOldFormat = version === undefined;
  const eventForHash = {
    ...event,
    integrity: { algorithm, ...(isOldFormat ? {} : { version }), previousHash }
  };

  return createHash("sha256")
    .update(JSON.stringify(toCanonicalValue(eventForHash, isOldFormat)))
    .digest("hex");
}

function toCanonicalValue(value: unknown, isOldFormat: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toCanonicalValue(item, isOldFormat));
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined && !(isOldFormat && key === "hash"))
        .map((key) => [key, toCanonicalValue(value[key], isOldFormat)])
    );
  }

  return value;
}

function isAuditEventIntegrity(value: unknown): value is AuditEventIntegrity {
  return (
    isPlainObject(value) &&
    value.algorithm === "sha256" &&
    (value.version === undefined || value.version === 2) &&
    (typeof value.previousHash === "string" || value.previousHash === null) &&
    typeof value.hash === "string"
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
