export const REDACTED_VALUE = "[REDACTED]";

/** Deeper than this, nothing is written. No real tool call nests so far, and an endless one must not stop the log. */
const MAX_DEPTH = 100;

// Compared in lower case and without "-", "_" and spaces, so "API-Key", "api_key" and "apiKey" are the same.
// packages/sdk-python/src/enforra/redaction.py has the same lists, and both are tested with packages/test-vectors.
const sensitiveKeyFragments = [
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "apikey",
  "authorization",
  "privatekey",
  "credential",
  "cookie"
];
const sensitiveKeys: ReadonlySet<string> = new Set(["pass", "pwd"]);

/** Texts that are a secret wherever they stand, by the way they look. */
const secretShapes: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
  /\bBearer\s+[-._~+/A-Za-z0-9]{16,}=*/gi,
  /\b(?:sk|rk|whsec)[-_](?=[a-z_-]{0,100}[A-Z0-9])[A-Za-z0-9_-]{16,}/g, // "sk-learn-extra-model" has no digit
  /\b(?:gh[opsur]_|github_pat_|gl(?:pat|dt|rt|cbt|ptt|ft|imt|agent|soat|ffct)-)[A-Za-z0-9_-]{16,}/g,
  /\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  // Not `\b`: in "archive_npm_...", the key begins right after a "_".
  /(?<![A-Za-z0-9])(?:npm_|hf_|ntn_|lin_api_|pplx-)[A-Za-z0-9]{16,}/g, // "npm_config_user_agent" has a "_" too early
  /(?<![A-Za-z0-9])(?:shp(?:at|ca|pa|ss)_|do[opr]_v1_|dapi)[A-Fa-f0-9]{16,}/g,
  /(?<![A-Za-z0-9])(?:pypi-AgE|glsa_|hv[bsr]\.)[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9])glc_[A-Za-z0-9+/]{16,}=*/g,
  /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\bhttps:\/\/hooks\.slack(?:-gov)?\.com\/[A-Za-z0-9_/-]+/gi, // whoever knows the address can write into the channel
  // Only at the start of a word. With a new try at each "eyJ-", a long text would take minutes.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g
];
const urlCredentials = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@:?#]*:[^\s/@?#]+@/gi;

/**
 * In an error message, a name such as "password" is enough to hide what follows it: a text in quotes, also in JSON that
 * stands inside of a text, or everything up to the next space.
 */
const secretName =
  "\\b[\\w-]{0,40}(?:token|api[-_]?key|authorization|password|passwd|passphrase|pwd|secret|private[-_]?key|credentials?)" +
  "(?:[-_]?(?:access|key|id|value|hash|[0-9]{1,6})){0,3}";
const scheme = "(?:(?:Bearer|Basic|Digest|Token|ApiKey|Api-Key|Key|OAuth|Negotiate)\\s+)?";
const afterQuotes = "[^\\s&,;:}\\]\"'\\\\]*"; // password="a"b
const secretValue = [
  "\\[REDACTED\\]", // so that a second time changes nothing
  `\\\\+"[^]*?\\\\+"${afterQuotes}`,
  `"(?:\\\\.|[^"\\\\])*"${afterQuotes}`,
  `'(?:\\\\.|[^'\\\\])*'${afterQuotes}`,
  "[^\\s&]+"
].join("|");
const namedSecret = new RegExp(
  `(${secretName}\\\\*["']?\\s*[=:]\\s*)${scheme}(?:${secretValue})`,
  "gi"
);
const cookies = /(\b(?:set-)?cookie["']?\s*:\s*)[^\r\n]+/gi;
const looseErrorShapes: readonly RegExp[] = [
  /\bBearer\s+[-._~+/A-Za-z0-9]+=*/gi,
  /\bsk[-_][A-Za-z0-9_=-]+/g
];

/** What the audit log gets of the arguments and the context of a call: plain JSON values without secrets. */
export function redactPayload(value: unknown): unknown {
  return redactValue(value, new Set());
}

export function redactErrorMessage(message: string): string {
  const withoutNamed = redactSecretShapes(message)
    .replace(cookies, `$1${REDACTED_VALUE}`)
    .replace(namedSecret, `$1${REDACTED_VALUE}`);
  return looseErrorShapes.reduce(
    (text, shape) => text.replace(shape, REDACTED_VALUE),
    withoutNamed
  );
}

function redactSecretShapes(text: string): string {
  return secretShapes
    .reduce((current, shape) => current.replace(shape, REDACTED_VALUE), text)
    .replace(urlCredentials, `$1${REDACTED_VALUE}@`);
}

/** `parents` are the objects around this value, so that one that contains itself is noticed. */
function redactValue(value: unknown, parents: Set<object>): unknown {
  if (typeof value === "string") {
    return redactSecretShapes(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (parents.has(value)) {
    return "[Circular]";
  }
  if (parents.size >= MAX_DEPTH) {
    return "[Too deep]";
  }

  parents.add(value);
  const redacted = redactObject(value, parents);
  parents.delete(value);
  return redacted;
}

function redactObject(value: object, parents: Set<object>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, parents));
  }
  if (value instanceof Map) {
    return redactEntries([...value.entries()], parents);
  }
  if (value instanceof Set) {
    return [...value].map((item) => redactValue(item, parents));
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[${value.byteLength} bytes]`;
  }
  if (value instanceof Error) {
    return { name: value.name, message: redactErrorMessage(value.message) };
  }
  // A date, a web address or an amount says itself what JSON writes for it.
  if ("toJSON" in value && typeof value.toJSON === "function") {
    return redactValue(value.toJSON(), parents);
  }

  return redactEntries(Object.entries(value), parents);
}

function redactEntries(entries: [unknown, unknown][], parents: Set<object>): object {
  // Object.fromEntries also keeps a key such as "__proto__", which an assignment would lose.
  return Object.fromEntries(
    entries.map(([key, nested]) => [
      String(key),
      shouldRedactKey(String(key)) ? REDACTED_VALUE : redactValue(nested, parents)
    ])
  );
}

function shouldRedactKey(key: string): boolean {
  const normalizedKey = key.replace(/[-_\s]/g, "").toLowerCase();
  return (
    sensitiveKeys.has(normalizedKey) ||
    sensitiveKeyFragments.some((fragment) => normalizedKey.includes(fragment))
  );
}
