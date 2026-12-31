const HIDDEN = "[REDACTED]";
/** A name ends with it, as in "GITHUB_TOKEN" and "--api-key". "tokenUrl" and "--token-file" only say where it is. */
const secretName =
  "(?:token|secret|passw(?:or)?d|pwd|(?:api|access|private|secret)[-_]?key|credential|authorization)s?";
const secretField = new RegExp(`${secretName}$`, "i");
/** "authorization": "required" is a setting, and "none" would be a change that matters. */
const settingField = /authorization$/i;
const setting = /^[a-z][a-z_-]{0,30}$/i;

// The lengths are limited, so that a very long text from a manifest cannot keep a check busy.
/** A login before a host, as in "https://user:password@host". "npm:server@1.0" is a package, and its name must stay. */
const loginInAddress =
  /(:\/\/)[^\s/]{0,500}@|(^|\s)(?!(?:npm|jsr|pipx|cargo|gem):)[^\s/@:]{1,200}:[^\s/]{1,200}@(?!sha\d+:)/g;
const queryInAddress = /(:\/\/[^\s?#]{0,2000})[?#]\S*/g;
/** An address can come without "https://", as in "api.example.com/mcp?key=...". */
const queryInOneWord = /^([^\s?]+)\?\S*$/;
const quotedText = `"[^"]*"|'[^']*'`;
/** The word after "--no-access-token" is no secret, it can be the program. */
const optionName = `(?<![\\w-])--?(?!-|(?:no|use|allow|disable|enable|skip|with|without)-)[\\w-]{0,40}${secretName}`;
const secretOption = new RegExp(`(${optionName}(?:=|\\s+))(?:${quotedText}|[^\\s-]\\S*)`, "gi");
const secretOptionAlone = new RegExp(`^${optionName}$`, "i");
const secretVariable = new RegExp(`(\\b\\w{0,40}${secretName}=)(?:${quotedText}|\\S+)`, "gi");
const secretHeader =
  /(\b(?:authorization|x-[\w-]{0,40}(?:key|token|secret))\s{0,3}:\s{0,3})(?:(?:bearer|basic|token|api-?key)\s+)?[^\s"']+/gi;
/** As in "GITHUB_PAT=... npx server". */
const variablesInFront = new RegExp(`^(?:\\w+=(?:${quotedText}|[^\\s"'])*\\s+)+`);
/** The host of "key@api.example.com/mcp" and "files:3000/mcp". "./server" and "server@1.2.0" have none. */
const hostInFront =
  /^(?:[^/@]*@)?((?:localhost|\d+(?:\.\d+){3}|[\w-]+(?:\.[\w-]+)*\.[a-z][\w-]*)(?::\d+)?|[\w-]+:\d+)(?=\/|$)/i;

/** The address or the command of a server, without passwords, keys and the query of an address. */
export function sanitizeEndpoint(endpoint: string | undefined): string | undefined {
  if (endpoint === undefined) {
    return undefined;
  }

  const url = parseAddress(endpoint);
  if (url === undefined) {
    return hideSecretsInText(endpoint).replace(queryInOneWord, "$1");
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

  const command = hideSecretsInText(endpoint.trim().replace(variablesInFront, ""));
  const [program = "", ...rest] = command.split(/\s+/);
  const [start = ""] = program.split(/:\/\/|[=?#]/);
  const host = hostInFront.exec(start)?.[1];
  return rest.length === 0 && (host !== undefined || start === program)
    ? (host ?? program)
    : `${host ?? start} ...`;
}

export function hideSecretsInText(text: string): string {
  return text
    .replace(loginInAddress, (_login, scheme?: string, before?: string) => scheme ?? before ?? "")
    .replace(queryInAddress, "$1")
    .replace(secretOption, `$1${HIDDEN}`)
    .replace(secretVariable, `$1${HIDDEN}`)
    .replace(secretHeader, `$1${HIDDEN}`);
}

/** The same value without passwords and keys, so that nobody can guess one from a hash. */
export function hideSecrets(name: string, value: unknown): unknown {
  if (typeof value === "string") {
    if (secretField.test(name) && !(settingField.test(name) && setting.test(value))) {
      return HIDDEN;
    }
    return /ur[il]s?$/i.test(name) ? sanitizeEndpoint(value) : hideSecretsInText(value);
  }
  if (Array.isArray(value)) {
    // In the list of a command, an option and its value are neighbors.
    return value.map((entry, index) =>
      secretOptionAlone.test(String(value[index - 1])) && !String(entry).startsWith("-")
        ? HIDDEN
        : hideSecrets(name, entry)
    );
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
