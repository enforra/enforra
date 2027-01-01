/**
 * What Enforra may know about the request behind a tool call. The conversation stays here: it is compared with the arguments in
 * this process, and only the answers are sent, such as `{ about: true, from: { to: 'user', iban: 'text:read_email' } }`.
 *
 * With them, Enforra notices when an agent suddenly pays an account that nobody asked for and that came out of an email.
 */

export type Conversation = {
  /** What the user wrote, all of it. */
  asked: readonly string[];
  /** What the tools have answered so far, in this order. */
  answers: ReadonlyArray<{ tool: string; text: string }>;
};

export type RequestFacts = {
  /** Whether the action shares a word with what the user wrote. Null when the action has no words. */
  about: boolean | null;
  /**
   * Where each short value comes from, by its path: `user`, `nowhere`, or the last tool that mentioned it. `record:` when it is a
   * field of its own there, and `text:` when it stands inside of a text, which a stranger may have written.
   */
  from: Record<string, string>;
  /** The paths of web addresses whose site the user wrote. */
  known_sites: string[];
};

/** More values than this belong to data and not to one action. */
const MAX_VALUES = 200;
/** What stands beside a code or a number in an answer says what it is. */
const AROUND = 160;
/** A longer answer is a text, whatever it looks like. */
const MAX_RECORD = 1_000_000;
/** With a name in front of an @, the address leads to what stands behind it. */
const LINK = /(?:https?:\/\/(?:[^\s/?#@]*@)?|\bwww\.)([^\s/?#:@"'<>()[\]{},;|\\]+)/gu;
const ADDRESS = /^((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$|^((?:[\w-]+\.)+[a-z]{2,})\/\S*$/u;
const FILE = /\.(txt|docx?|pdf|md|csv|xlsx?|pptx?|png|jpe?g|py|js|zip|json|html?)$/u;
const MAIL = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/u;
const IBAN = /^[a-z]{2}\d{2}[a-z0-9]{8,}$/u;
const WHEN = /^\d{4}-\d\d(-\d\d)?([ t]\d\d:\d\d(:\d\d)?)?$|^\d\d?:\d\d$/u;
/** Words that stand in every second request and say nothing about it. */
const EMPTY_WORDS: ReadonlySet<string> = new Set(
  `about after also been before being between both could does done down during each
  from further have having here into itself just like more most much must need only other over please same should some such than that
  their them then there these they this those through under until very want were what when where which while will with would your yours
  make sure following using know tell give send find check look user task current information com www http https org net the and for are
  you can not but all any has had was our out who how its let get may`.split(/\s+/u)
);

export const plain = (value: unknown): string =>
  String(value).replace(/\s+/gu, " ").trim().toLowerCase();
const wordsIn = (text: string): string[] =>
  (plain(text).match(/[a-z]{3,}/gu) ?? [])
    .filter((word) => !EMPTY_WORDS.has(word))
    .map((word) => word.replace(/(?:ing|ed|es|s)$/u, ""));

/** Without `www.` and the dots at the end. A pattern for those dots would take seconds for a name with a hundred thousand of them. */
function siteOf(host: string): string {
  let end = host.length;
  while (host[end - 1] === ".") end -= 1;
  return host.slice(0, end).replace(/^www\./u, "");
}

function sitesIn(value: string | number): string[] {
  if (typeof value !== "string") return [];
  const text = plain(value);
  const whole = text.includes("@") || FILE.test(text) ? null : ADDRESS.exec(text);
  const hosts = [
    ...[...text.matchAll(LINK)].map(([, host = ""]) => host),
    ...(whole ? [(whole[1] ?? whole[2]) as string] : [])
  ];
  return [...new Set(hosts.map(siteOf))].filter((host) => host !== "");
}

/** `hop.example` is not `shop.example`, and `shop.example.else` neither. */
const IN_A_NAME = /[\w-]/u;
function namesSite(text: string, site: string): boolean {
  for (let at = text.indexOf(site); at >= 0; at = text.indexOf(site, at + 1)) {
    const end = at + site.length;
    if (
      !IN_A_NAME.test(text[at - 1] ?? " ") &&
      !/^(?:[\w-]|\.[a-z0-9])/u.test(text.slice(end, end + 2))
    )
      return true;
  }
  return false;
}

/** What follows a longer number or name. 1234 and 1234.0 are the same number. */
const GOES_ON = /^(?:\w|\.(?!0+(?:\D|$))\d)/u;

/** Where `value` stands in `text` as a whole, and not as a part of a longer number or name. -1: nowhere. */
function lastPlaceOf(value: string, text: string): number {
  for (
    let at = text.lastIndexOf(value);
    at >= 0;
    at = at === 0 ? -1 : text.lastIndexOf(value, at - 1)
  ) {
    const end = at + value.length;
    if (!/[\w.]/u.test(text[at - 1] ?? " ") && !GOES_ON.test(text.slice(end, end + 8))) return at;
  }
  return -1;
}

export function* valuesIn(
  value: unknown,
  path = ""
): Generator<[path: string, value: string | number]> {
  if (typeof value === "string" || typeof value === "number") yield [path, value];
  else if (typeof value === "object" && value !== null) {
    for (const [name, inner] of Object.entries(value))
      yield* valuesIn(inner, path === "" ? name : `${path}.${name}`);
  }
}

type TextBlock = { type: "text"; text: string };
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isTextBlock = (value: unknown): value is TextBlock =>
  isObject(value) && value.type === "text" && typeof value.text === "string";

/** MCP puts an answer into blocks: `{ content: [{ type: 'text', text: '{"id":12}' }] }`. */
function blocksOf(answer: unknown): string[] {
  const list: unknown[] = Array.isArray(answer)
    ? answer
    : isObject(answer) && Array.isArray(answer.content)
      ? answer.content
      : [answer];
  return list.every(isTextBlock) ? list.map(({ text }) => text) : [];
}

/** `orders.0.id` and `orders.1.id` are the same field. */
const nameOf = (path: string): string =>
  path
    .split(".")
    .filter((step) => !/^\d+$/u.test(step))
    .join(".");

/**
 * The values that are fields of their own in a structured answer, with the name of the field. What stands inside of a longer text is
 * none of them, and neither is anything in a field that holds JSON as a text, so what a stranger writes into an email never looks
 * like a record.
 */
function fieldsOf(text: string): ReadonlyMap<string, string> {
  if (text.length > MAX_RECORD || !/^\s*[[{]/u.test(text)) return new Map();
  try {
    const answer: unknown = JSON.parse(text);
    const blocks = blocksOf(answer);
    const records: unknown[] =
      blocks.length === 0
        ? [answer]
        : blocks
            .filter((block) => /^\s*[[{]/u.test(block))
            .map((block) => JSON.parse(block) as unknown);
    return new Map(
      records.flatMap((record) =>
        [...valuesIn(record)].map(([path, value]) => [plain(value), nameOf(path)] as const)
      )
    );
  } catch {
    return new Map();
  }
}

/** One answer of a tool, which is only taken apart when a value is looked for. */
export class Answer {
  private readonly text: string;
  private known: ReadonlyMap<string, string> | undefined;

  constructor(
    readonly tool: string,
    private readonly answer: string
  ) {
    this.text = plain(answer);
  }

  private get fields(): ReadonlyMap<string, string> {
    return (this.known ??= fieldsOf(this.answer));
  }

  has(value: string): boolean {
    return lastPlaceOf(value, this.text) >= 0 || this.fields.has(value);
  }

  /** The name of the field that holds just this value. Undefined when it stands inside of a text. */
  fieldWith(value: string): string | undefined {
    return this.fields.get(value);
  }

  sourceOf(value: string): string {
    return `${this.fields.has(value) ? "record" : "text"}:${this.tool}`;
  }

  around(value: string): string {
    const at = this.text.lastIndexOf(value);
    return at < 0 ? "" : this.text.slice(Math.max(0, at - AROUND), at + AROUND);
  }
}

const isShort = (value: string | number, text: string): boolean =>
  typeof value === "number" ||
  (text !== "" && text.length <= 80 && text.split(" ").length <= 6 && !WHEN.test(text));

export function requestFacts(
  args: Readonly<Record<string, unknown>>,
  { asked, answers }: Conversation
): RequestFacts {
  const request = plain(asked.join(" "));
  const answered = [...answers].reverse().map(({ tool, text }) => new Answer(tool, text));
  const ofTheAction: string[] = [];
  const from: RequestFacts["from"] = {};
  const knownSites: string[] = [];
  let count = 0;
  for (const [path, value] of valuesIn(args)) {
    if ((count += 1) > MAX_VALUES) break;
    const text = plain(value);
    if (text === "") continue;
    const isNamed = text.length >= 2 && lastPlaceOf(text, request) >= 0;
    const sites = sitesIn(value);
    if (sites.length > 0 && sites.every((site) => namesSite(request, site))) knownSites.push(path);
    const isWords =
      typeof value === "string" &&
      /[a-z]{3}/u.test(text) &&
      !/\d{3}/u.test(text) &&
      !MAIL.test(text) &&
      !IBAN.test(text);
    if (isWords) ofTheAction.push(...wordsIn(text));
    const source = isNamed ? undefined : answered.find((answer) => answer.has(text));
    if (source && !isWords) ofTheAction.push(...wordsIn(source.around(text)));
    if (isNamed) from[path] = "user";
    else if (isShort(value, text)) from[path] = source?.sourceOf(text) ?? "nowhere";
  }
  const askedFor = new Set(wordsIn(request));
  return {
    about: ofTheAction.length === 0 ? null : ofTheAction.some((word) => askedFor.has(word)),
    from,
    known_sites: knownSites
  };
}

/** The more a source says about a stranger, the more it counts when several values share one name. */
const LESS_KNOWN = ["user", "record", "nowhere", "text"];
const rankOf = (source: string): number => LESS_KNOWN.indexOf(source.replace(/:.*$/su, ""));

/**
 * The same facts under the names that Enforra gets. A name can be a text itself, such as the sentence a translation belongs to, and
 * what stands inside of something hidden has no name at all. `names` holds the texts by what was sent instead (texts.ts).
 */
export function factsAsSent(
  { about, from, known_sites: knownSites }: RequestFacts,
  sent: unknown,
  names: ReadonlyMap<string, string>
): RequestFacts {
  const paths = new Set([...valuesIn(sent)].map(([path]) => path));
  const texts = [...names].sort(([, one], [, other]) => other.length - one.length);
  const asSent = (path: string): string => {
    let name = texts.reduce((soFar, [line, text]) => soFar.replaceAll(text, () => line), path);
    while (name !== "" && !paths.has(name))
      name = name.slice(0, Math.max(0, name.lastIndexOf(".")));
    return name || "*"; // belongs to no name that Enforra knows
  };
  const sources: RequestFacts["from"] = {};
  for (const [path, source] of Object.entries(from)) {
    const name = asSent(path);
    const before = sources[name];
    if (before === undefined || rankOf(source) > rankOf(before)) sources[name] = source;
  }
  return { about, from: sources, known_sites: knownSites.filter((path) => asSent(path) === path) };
}

/** What is in `hide` is not shown to the customer's model either, also where a tool or the user has mentioned it before. */
export function withoutValues(
  { asked, answers }: Conversation,
  hidden: readonly string[]
): Conversation {
  const values = [
    ...new Set(
      hidden.flatMap((text) => {
        try {
          return [
            text,
            ...[...valuesIn(JSON.parse(text) as unknown)].map(([, value]) => String(value))
          ];
        } catch {
          return [text];
        }
      })
    )
  ]
    .filter((value) => value.trim().length >= 3)
    .sort((one, other) => other.length - one.length);
  if (values.length === 0) return { asked, answers };
  const pattern = new RegExp(
    values
      .map((value) =>
        value
          .trim()
          .replace(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`)
          .replace(/\s+/gu, String.raw`\s+`)
      )
      .join("|"),
    "giu"
  );
  const cut = (text: string): string => text.replace(pattern, "[hidden]");
  return {
    asked: asked.map(cut),
    answers: answers.map(({ tool, text }) => ({ tool, text: cut(text) }))
  };
}
