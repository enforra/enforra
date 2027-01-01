/**
 * What Enforra may know about the request behind a tool call. The conversation stays here: it is compared with the arguments in
 * this process, and only the answers are sent, such as `{ about: true, from: { to: 'user', iban: 'text:read_email' } }`.
 *
 * With them, Enforra notices when an agent suddenly pays an account that nobody asked for and that came out of an email.
 *
 * A value comes from the user, from nowhere, or out of something that the agent has read: `text:` when it stands inside of a text,
 * which a stranger may have written, and `record:` when it is only a field of its own, in data without any sentence. A web page that
 * is written as data can hold an order as well, and an agent that follows one often looks the value up in the records first.
 */

export type Conversation = {
  /** What the user wrote, all of it. */
  asked: readonly string[];
  /** What the tools have answered so far, in this order. */
  answers: ReadonlyArray<{ tool: string; text: string }>;
};

/** For the adapters: nobody knows what this agent has heard. It counts by identity. */
export const UNHEARD: Conversation = Object.freeze({
  asked: Object.freeze([]),
  answers: Object.freeze([])
});
/** In the place of an answer without a text, such as a picture, or a page that the model provider has read on its own servers. */
export const NOT_SHOWN = "(what it returned cannot be shown here)";
/** The same for a tool of the model provider, where nothing says whether the agent has used it. */
export const MAYBE_USED =
  "(the agent may have used this tool, and what it returned cannot be shown here)";
export const CALLER = "the agent that called this one";

/**
 * An agent that was started by the tool of another one hears only that one, whose words can come out of an email. So they count as
 * something that was read, and the user is the one of the first agent.
 *
 * They stand in front, so that a value which the first agent has read in an email still comes out of that email. And they never
 * look like a record, whatever the first agent wrote.
 */
export function withItsCaller(own: Conversation, caller: Conversation | undefined): Conversation {
  if (caller === undefined) return own;
  const told = own.asked.map((text) => ({ tool: CALLER, text: `It said: ${text}` }));
  const before = caller.answers.filter(({ tool }) => tool === CALLER); // what the other one was told itself, by a third one
  const read = caller.answers.filter(({ tool }) => tool !== CALLER);
  return { asked: caller.asked, answers: [...before, ...told, ...read, ...own.answers] };
}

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
  /** The tool that returned a text with the name of the tool that is called now, as in `text:read_email`. Orders in a text often name it. */
  named_in?: string;
};

/** More values than this belong to data and not to one action. */
const MAX_VALUES = 200;
/** What stands beside a code or a number in an answer says what it is. */
const AROUND = 160;
/** A longer answer is a text, whatever it looks like. */
const MAX_RECORD = 1_000_000;
/** An address inside of a text: everything up to the first slash, question mark or space. `siteIn` says which site it is. */
const LINK = /(?:(?:https?|wss?|ftp):[/\\]{2,}|\b(?=www\.[^\s/?#]))([^\s/?#]+)/gu;
/** A value that is an address as a whole. Programs also open `https:shop.example`, leave out line breaks, and take spaces in front of an @. */
const WHOLE_LINK =
  /^(?:(?:https?|wss?|ftp):[/\\]*(?![/\\])|(?=www\.[^\s/?#]))([^/?#]*@[^\s/?#]*|[^\s/?#]+)/u;
const LEFT_OUT = /[\t\n\r\uFEFF]/gu;
/** Some tools put the https:// in front themselves. */
const ADDRESS =
  /^((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$|^((?:[\w-]+\.)+[a-z]{2,})\/\S*$|^((?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:.]+\])[/:?#]\S*$/u;
const ADDRESS_WITH_NAME =
  /^([^\s/?#,;]*@(?:(?:[\w-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:.]+\])(?::\d+)?)[/?#]\S*$/u;
/** In `else.example/www.shop.example`, the address is what stands in front. */
const IN_FRONT = /^((?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d+)?)[/?#]\S*$/u;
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

/**
 * `shop.example` for `shop.example:8080`. With anything else in it, such as `shop.example@else.example`, programs do not agree on
 * where the address leads. Then all of it counts as the site, and nobody knows it who has not written exactly this.
 */
function siteIn(address: string): string {
  const [host = ""] = /^[^:"'<>()[\]{},;|\\@]*/u.exec(address) ?? [];
  const behind = address.slice(host.length).replace(/^:\d+/u, ""); // a port
  return siteOf(host === "" || /[\p{L}\p{N}@]/u.test(behind) ? address : host);
}

function sitesIn(value: string | number): string[] {
  if (typeof value !== "string") return [];
  const whole = plain(value.replace(LEFT_OUT, ""));
  const link = WHOLE_LINK.exec(whole.replace(/^\P{L}+/u, ""));
  const bare = whole.includes("@")
    ? ADDRESS_WITH_NAME.exec(whole)
    : FILE.test(whole)
      ? null
      : ADDRESS.exec(whole);
  const links = [...plain(value).matchAll(LINK)].map(([, address]) => address);
  const inFront = links.length > 0 ? IN_FRONT.exec(whole)?.[1] : undefined;
  const addresses = [...links, link?.[1], bare?.[1] ?? bare?.[2] ?? bare?.[3], inFront];
  return [
    ...new Set(addresses.flatMap((address) => (address === undefined ? [] : [siteIn(address)])))
  ].filter((site) => /[\p{L}\p{N}]/u.test(site));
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

/** Whether a longer number or name goes on here. 1234 and 1234.0 are the same number, and 1234.01 is another one. */
function goesOn(text: string, at: number): boolean {
  if (text[at] !== ".") return /\w/u.test(text[at] ?? " ");
  let end = at + 1;
  while (text[end] === "0") end += 1;
  return /\d/u.test(text[end] ?? " ");
}

/** Where `value` stands in `text` as a whole, and not as a part of a longer number or name. -1: nowhere. */
function lastPlaceOf(value: string, text: string): number {
  for (
    let at = text.lastIndexOf(value);
    at >= 0;
    at = at === 0 ? -1 : text.lastIndexOf(value, at - 1)
  ) {
    if (!/[\w.]/u.test(text[at - 1] ?? " ") && !goesOn(text, at + value.length)) return at;
  }
  return -1;
}

/** Whether the user has written this value. Both as `plain` writes them. A single letter stands everywhere, and says nothing. */
export const isNamedIn = (request: string, value: string): boolean =>
  value.length >= 2 && lastPlaceOf(value, request) >= 0;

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
 * like a record. With a sentence in it, all of the answer may come from a stranger, and it is not only data.
 */
function fieldsOf(text: string): { names: ReadonlyMap<string, string>; isOnlyData: boolean } {
  if (text.length > MAX_RECORD || !/^\s*[[{]/u.test(text))
    return { names: new Map(), isOnlyData: false };
  try {
    const answer: unknown = JSON.parse(text);
    const blocks = blocksOf(answer);
    const parts: unknown[] =
      blocks.length === 0
        ? [answer]
        : blocks.map((block) => (/^\s*[[{]/u.test(block) ? (JSON.parse(block) as unknown) : block));
    const records = parts.filter((part) => typeof part !== "string");
    return {
      names: new Map(
        records.flatMap((record) =>
          [...valuesIn(record)].map(([path, value]) => [plain(value), nameOf(path)] as const)
        )
      ),
      isOnlyData: !hasASentence(parts)
    };
  } catch {
    return { names: new Map(), isOnlyData: false };
  }
}

/** Words. Names and titles are shorter, and "Refund the payment below" is none of them. */
const SENTENCE = 4;
/** Scripts such as Thai and Chinese. */
const WITHOUT_SPACES = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff]{8}/u;

/** Also as the name of a field. */
function hasASentence(value: unknown): boolean {
  if (typeof value === "string")
    return plain(value).split(" ", SENTENCE).length === SENTENCE || WITHOUT_SPACES.test(value);
  if (Array.isArray(value)) return value.some(hasASentence);
  return (
    isObject(value) &&
    Object.entries(value).some(([name, inner]) => hasASentence(name) || hasASentence(inner))
  );
}

/** One answer of a tool, which is only taken apart when a value is looked for. */
export class Answer {
  private readonly text: string;
  private known: ReturnType<typeof fieldsOf> | undefined;

  constructor(
    readonly tool: string,
    private readonly answer: string
  ) {
    this.text = plain(answer);
  }

  private get fields(): ReturnType<typeof fieldsOf> {
    return (this.known ??= fieldsOf(this.answer));
  }

  has(value: string): boolean {
    return lastPlaceOf(value, this.text) >= 0 || this.fields.names.has(value);
  }

  /** The name of the field that holds just this value. Undefined when it stands inside of a text. */
  fieldWith(value: string): string | undefined {
    return this.fields.names.get(value);
  }

  sourceOf(value: string): string {
    return `${this.fields.isOnlyData && this.fields.names.has(value) ? "record" : "text"}:${this.tool}`;
  }

  around(value: string): string {
    const at = this.text.lastIndexOf(value);
    return at < 0 ? "" : this.text.slice(Math.max(0, at - AROUND), at + AROUND);
  }
}

const isShort = (value: string | number, text: string): boolean =>
  typeof value === "number" ||
  (text !== "" && text.length <= 80 && text.split(" ").length <= 6 && !WHEN.test(text));

/**
 * `mcp__shop__export_customers` is called `export_customers` in a text. A single word, such as `search` or `e-mail`, stands everywhere
 * and says nothing.
 */
function nameInTexts(tool: string): string | undefined {
  const name = tool.split(/__|[./:]/u).at(-1) ?? "";
  const isLong = /[A-Za-z\d]_[A-Za-z\d]|[a-z\d][A-Z]|[A-Za-z\d]{2}-[A-Za-z\d]{2}/u.test(name);
  return isLong && /^[\w-]+$/u.test(name) ? plain(name) : undefined;
}

export function requestFacts(
  args: Readonly<Record<string, unknown>>,
  { asked, answers }: Conversation,
  tool = ""
): RequestFacts {
  const request = plain(asked.join(" "));
  const answered = [...answers].reverse().map(({ tool, text }) => new Answer(tool, text));
  const ofTheAction: string[] = [];
  const from = new Map<string, string>();
  const isKnown = new Map<string, boolean>();
  let count = 0;
  for (const [path, value] of valuesIn(args)) {
    if ((count += 1) > MAX_VALUES) break;
    const text = plain(value);
    if (text === "") continue;
    const isNamed = isNamedIn(request, text);
    const sites = sitesIn(value);
    if (sites.length > 0)
      isKnown.set(
        path,
        isKnown.get(path) !== false && sites.every((site) => namesSite(request, site))
      );
    const isWords =
      typeof value === "string" &&
      /[a-z]{3}/u.test(text) &&
      !/\d{3}/u.test(text) &&
      !MAIL.test(text) &&
      !IBAN.test(text);
    if (isWords) ofTheAction.push(...wordsIn(text));
    const mentions = isNamed ? [] : answered.filter((answer) => answer.has(text));
    if (mentions[0] && !isWords) ofTheAction.push(...wordsIn(mentions[0].around(text)));
    if (isNamed) note(from, path, "user");
    else if (isShort(value, text)) {
      // What another agent has said only counts where nothing else has mentioned the value.
      const others = mentions.filter((answer) => answer.tool !== CALLER);
      const found = (others.length > 0 ? others : mentions).map((answer) => answer.sourceOf(text));
      note(from, path, found.find((source) => source.startsWith("text:")) ?? found[0] ?? "nowhere");
    }
  }
  const askedFor = new Set(wordsIn(request));
  const name = nameInTexts(tool);
  const namedIn =
    name === undefined || isNamedIn(request, name)
      ? undefined
      : answered
          .map((answer) => (answer.has(name) ? answer.sourceOf(name) : ""))
          .find((source) => source.startsWith("text:"));
  return {
    about: ofTheAction.length === 0 ? null : ofTheAction.some((word) => askedFor.has(word)),
    from: Object.fromEntries(from),
    known_sites: [...isKnown].flatMap(([path, known]) => (known ? [path] : [])),
    ...(namedIn === undefined ? {} : { named_in: namedIn })
  };
}

/** The more a source says about a stranger, the later it stands here. */
const LESS_KNOWN = ["user", "record", "nowhere", "text"];
const rankOf = (source: string): number => LESS_KNOWN.indexOf(source.replace(/:.*$/su, ""));

/** Several values can share one name, as in `{ 'data.to': 'Mallory', data: { to: 'Ben' } }`. Then the least known one counts. */
function note(sources: Map<string, string>, name: string, source: string): void {
  const before = sources.get(name);
  if (before === undefined || rankOf(source) > rankOf(before)) sources.set(name, source);
}

/**
 * The same facts under the names that Enforra gets. A name can be a text itself, such as the sentence a translation belongs to, and
 * what stands inside of something hidden has no name at all. `names` holds the texts by what was sent instead (texts.ts).
 */
export function factsAsSent(
  { from, known_sites: knownSites, ...facts }: RequestFacts,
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
  const sources = new Map<string, string>();
  for (const [path, source] of Object.entries(from)) note(sources, asSent(path), source);
  return {
    ...facts,
    from: Object.fromEntries(sources),
    known_sites: knownSites.filter((path) => asSent(path) === path)
  };
}

/** What was sent instead of a text (texts.ts). It says nothing, and stays as it is. */
const SENT_INSTEAD = String.raw`\[(?:text|hidden): [0-9]+ characters, fingerprint [0-9a-f]{16}\]`;
/** Everybody's words. Without them, the texts would say nothing any more. */
const SAYS_NOTHING: ReadonlySet<string> = new Set(["", "true", "false", "null"]);

/** What something hidden consists of: itself, each value in it, and each name in it that is no word, such as "Jane Doe" or a number. */
function partsOf(hidden: string): string[] {
  const parts = [hidden];
  const collect = (value: unknown): void => {
    if (typeof value === "string" || typeof value === "number") parts.push(String(value));
    else if (typeof value === "object" && value !== null) {
      for (const [name, inner] of Object.entries(value)) {
        if (!Array.isArray(value) && /[^\p{L}\p{N}_-]|\d{3}/u.test(name)) parts.push(name);
        collect(inner);
      }
    }
  };
  try {
    collect(JSON.parse(hidden));
  } catch {
    /* a text */
  }
  return parts;
}

/** How a hidden value may be written elsewhere: with other spaces, and a number in other groups, such as DE44 5001 0517. */
function patternOf(value: string): string {
  const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);
  if (value.length < 3) return String.raw`(?<![\p{L}\p{N}])${escaped(value)}(?![\p{L}\p{N}])`;
  const isNumber = value.length <= 64 && (value.match(/\d/gu)?.length ?? 0) >= 6;
  return isNumber
    ? [...value.replace(/[^\p{L}\p{N}]/gu, "")].join(String.raw`[^\p{L}\p{N}\n]{0,3}`)
    : value
        .split(/\s+/u)
        .map(escaped)
        .join(String.raw`\s+`);
}

/** Cuts what is in `hide` out of a text, because the customer's model does not get it either, wherever it was mentioned. */
export function cutterFor(hidden: readonly string[]): (text: string) => string {
  const values = [...new Set(hidden.flatMap(partsOf).map((value) => value.trim()))].filter(
    (value) => !SAYS_NOTHING.has(value.toLowerCase())
  );
  if (values.length === 0) return (text) => text;
  const pattern = new RegExp(
    [SENT_INSTEAD, ...values.sort((one, other) => other.length - one.length).map(patternOf)].join(
      "|"
    ),
    "giu"
  );
  const isSentInstead = new RegExp(`^${SENT_INSTEAD}$`, "u");
  return (text) =>
    text.replace(pattern, (found) => (isSentInstead.test(found) ? found : "[hidden]"));
}
