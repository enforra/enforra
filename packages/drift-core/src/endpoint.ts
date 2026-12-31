const HIDDEN = "[REDACTED]";
const secretName =
  "(?:token|secret|passw(?:or)?d|pwd|(?:api|access|private)[-_]?key|credential|authorization)";
const secretNames = new RegExp(secretName, "i");

// The lengths are limited, so that a very long text from a manifest cannot keep a check busy.
/** A login before a host, as in "https://user:password@host" and "user:password@host/db". */
const loginInAddress = /(:\/\/)[^\s/]{0,500}@|(^|\s)[^\s/@:]{1,200}:[^\s/]{1,200}@/g;
const queryInAddress = /(:\/\/[^\s?#]{0,2000})[?#]\S*/g;
const secretOption = new RegExp(
  `(--?[\\w-]{0,40}${secretName}[\\w-]{0,40}(?:=|\\s+))[^\\s-]\\S*`,
  "gi"
);
const secretVariable = new RegExp(`(\\b\\w{0,40}${secretName}\\w{0,40}=)\\S+`, "gi");

/** The address or the command of a server, without passwords, keys and the query of an address. */
export function sanitizeEndpoint(endpoint: string | undefined): string | undefined {
  if (endpoint === undefined) {
    return undefined;
  }

  const url = parseAddress(endpoint);
  if (url === undefined) {
    return hideSecretsInText(endpoint);
  }

  url.search = "";
  url.hash = "";
  url.username = "";
  url.password = "";
  return url.toString();
}

/** What a report shows of an endpoint: never the path or the options, because a key can stand there. */
export function describeEndpoint(endpoint: string): string {
  const url = parseAddress(endpoint);
  if (url !== undefined) {
    return `${url.protocol}//${url.host}`;
  }

  const [program = "", ...rest] = hideSecretsInText(endpoint).trim().split(/\s+/);
  const start = program.split("://")[0] ?? "";
  return start === program && rest.length === 0 ? program : `${start} ...`;
}

export function hideSecretsInText(text: string): string {
  return text
    .replace(loginInAddress, (_login, scheme?: string, before?: string) => scheme ?? before ?? "")
    .replace(queryInAddress, "$1")
    .replace(secretOption, `$1${HIDDEN}`)
    .replace(secretVariable, `$1${HIDDEN}`);
}

/** The same value without passwords and keys, so that nobody can guess one from a hash. */
export function hideSecrets(name: string, value: unknown): unknown {
  if (typeof value === "string") {
    return secretNames.test(name) ? HIDDEN : hideSecretsInText(value);
  }
  if (Array.isArray(value)) {
    // In the list of a command, an option and its value are neighbors.
    return value.every((entry) => typeof entry === "string")
      ? hideSecrets(name, value.join("\n"))
      : value.map((entry) => hideSecrets(name, entry));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, hideSecrets(key, nested)])
    );
  }
  return value;
}

function parseAddress(endpoint: string): URL | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint)) {
    return undefined;
  }

  try {
    return new URL(endpoint);
  } catch {
    return undefined;
  }
}
