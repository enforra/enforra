/**
 * Which values of a tool call are texts, and what Enforra gets instead of them.
 *
 * An email, a message or the content of a file stays in this process. Enforra gets a line in its place, such as
 * "[text: 412 characters, fingerprint 9f86d081884c7d65]". For each value, the first of these decides:
 *
 * 1. Its name is in `hide`: it stays here.
 * 2. Its name is in `send`: it is sent.
 * 3. Rules have to read it, such as a command, a path or an address: it is sent.
 * 4. Its name says that it is a text, such as "body" or "comment": it stays here.
 * 5. It looks like a text, with more than 120 characters or more than one line: it stays here.
 * 6. Everything else is sent: names, amounts, ids, titles, switches.
 */
import { createHmac } from "node:crypto";

// The lists ----------------------------------------------------------------------------------------------------------

export const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

/** Names of texts. The last word of a name decides: "email_body" and "emailBody" are texts like "body". */
const TEXTS = words(`
  message messages msg text texts body bodies content contents html markdown subject subjects comment comments note notes
  remark remarks description descriptions caption captions transcript transcripts letter letters reply replies question
  questions answer answers response responses prompt prompts instruction instructions post posts tweet tweets sms memo
  memos feedback review reviews bio article articles excerpt excerpts signature paragraph paragraphs sentence sentences`);
/** What tools that edit files call a part of one. */
const PARTS_OF_FILES = words("old_string new_string old_str new_str lines");

/** Rules have to read these, so they are sent however long they are. */
const READ_BY_RULES = words(`
  code statement statements href endpoint filename file_name to cc bcc from sender recipient recipients phone phones
  attendees invitees members users`);
/** Here the last word of a name decides again: "shell_command", "image_url", "file_paths". */
const READ_BY_RULES_AS_LAST_WORD = words(`
  command commands cmd cmds script scripts sql query queries url urls uri uris link links path paths address addresses id
  ids`);
/** An address is read by rules too. But some tools call a whole email "email", and that is a text. */
const EMAILS = words("email emails mail mails");

/**
 * These say nothing, and neither do numbers and languages. So "body_plain", "comment_2" and "description_en" are a body, a
 * comment and a description, and "command_line" is a command. In an object, such a name stands for the name of the
 * object: body.data, comments.2, description.en.
 */
const SAY_NOTHING =
  "value|values|raw|plain|rendered|data|default|template|line|part|parts|block|blocks|chunk|chunks|item|items|old|new|" +
  "short|long|full|original";
const LANGUAGES = "ar|cs|da|de|en|es|fi|fr|it|ja|ko|nb|nl|pl|pt|ru|sv|tr|uk|zh";
const REGIONS = "at|be|br|ca|ch|cn|gb|hk|in|mx|tw|us"; // none that is a language as well

const LONGEST_VALUE = 120; // characters

// Is it a text? ------------------------------------------------------------------------------------------------------

/** emailBody, email-body and EMAIL_BODY are one name: email_body. */
export function sameName(name: string): string {
  const split = name.replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, "_");
  return (
    split
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_|_$/gu, "")
      .toLowerCase() || name
  );
}

export const lastWord = (name: string): string => name.slice(name.lastIndexOf("_") + 1);

const END_THAT_SAYS_NOTHING = new RegExp(
  `(?:(?:^|_)(?:${SAY_NOTHING}|(?:${LANGUAGES})(?:_(?:${REGIONS}))?)|(?:^|_|(?<=[a-z]))[0-9]+)+$`,
  "u"
);

/** The name without an end that says nothing. Nothing is left of "en", of "2" and of "$". */
export const meaningOf = (name: string): string =>
  /\p{L}/u.test(name) ? name.replace(END_THAT_SAYS_NOTHING, "") : "";

function isNamedAsText(name: string): boolean {
  return TEXTS.has(lastWord(meaningOf(name))) || PARTS_OF_FILES.has(name);
}

/**
 * Spaces and line breaks around a value and invisible characters do not count, because Enforra ignores them too when it
 * compares a value with a rule. With them, an agent could hide the table "customers" from a rule that blocks it.
 */
function looksLikeText(given: string): boolean {
  const value = given.replace(/\p{Cf}/gu, "").trim();
  return /[\n\r\u2028\u2029]/u.test(value) || charactersIn(value) > LONGEST_VALUE;
}

/** Rules 3 to 6. */
function isText(name: string, value: string): boolean {
  if (value === "" || /^https?:\/\/\S+$/u.test(value)) return false;
  if (isNamedAsText(name)) return true;
  const plain = meaningOf(name);
  if (EMAILS.has(lastWord(plain))) return !areAddresses(value);
  if (READ_BY_RULES.has(plain) || READ_BY_RULES_AS_LAST_WORD.has(lastWord(plain))) return false;
  return looksLikeText(value);
}

/** Each part is an address, perhaps with a name of a few words before it: Jane van der Berg <jane@example.com>. */
function areAddresses(value: string): boolean {
  const parts = value.replace(/"[^"\r\n]*"/gu, "").split(/[,;\r\n]+/u); // "Berg, Jane" <jane@example.com>
  return parts.every(
    (part) =>
      /^\s*(?:\S+\s+){0,5}<?[^\s@<>]+@[^\s@<>]+>?\s*$/u.test(part) ||
      part.split(/\s+/u).every((word) => word === "" || word.includes("@"))
  );
}

// What is sent instead -----------------------------------------------------------------------------------------------

/** Goes through the arguments of one call, however deep they are, and keeps the texts. */
export class Keeper {
  readonly kept: string[] = [];
  /** Names that are texts themselves, by what was sent instead. */
  readonly names = new Map<string, string>();
  readonly #apiKey: string;
  readonly #hide: ReadonlySet<string>;
  readonly #send: ReadonlySet<string>;

  /** `hide` and `send` hold names as sameName() writes them. */
  constructor(apiKey: string, hide: ReadonlySet<string>, send: ReadonlySet<string>) {
    this.#apiKey = apiKey;
    this.#hide = hide;
    this.#send = send;
  }

  /** The value as Enforra gets it. It has to be plain JSON. `wanted` says that it is part of something in `send`. */
  sent(value: unknown, name = "", wanted = false): unknown {
    if (this.#hide.has(name))
      return this.#keep("hidden", typeof value === "string" ? value : JSON.stringify(value));
    const open = wanted || this.#send.has(name);
    if (Array.isArray(value)) return value.map((item) => this.sent(item, name, open)); // an item has the name of its list
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.#key(key, open),
          this.sent(item, this.#nameInside(name, key), open)
        ])
      );
    }
    if (typeof value !== "string" || (open && this.#hide.size === 0)) return value;
    // A string can hold more arguments as JSON. But the content of a file is a text, also when the file is JSON.
    const inner = isNamedAsText(name) && !open ? undefined : fromJson(value);
    if (inner !== undefined) return JSON.stringify(this.sent(inner, name, open));
    return isText(name, value) && !open ? this.#keep("text", value) : value;
  }

  #nameInside(name: string, key: string): string {
    const own = key.length > LONGEST_VALUE ? "" : sameName(key);
    return meaningOf(own) !== "" || this.#hide.has(own) || this.#send.has(own) ? own : name;
  }

  /** Even the name of a value can be a text, such as the sentence a translation belongs to. */
  #key(key: string, open: boolean): string {
    if (open || !looksLikeText(key)) return key;
    const sent = this.#keep("text", key);
    this.names.set(sent, key);
    return sent;
  }

  /** With the fingerprint, Enforra can tell two texts apart. Without the API key nobody can guess the text from it. */
  #keep(kind: "text" | "hidden", text: string): string {
    this.kept.push(text);
    return `[${kind}: ${charactersIn(text)} characters, fingerprint ${fingerprint(this.#apiKey, text)}]`;
  }
}

export function fingerprint(apiKey: string, text: string): string {
  return createHmac("sha256", apiKey).update(text).digest("hex").slice(0, 16);
}

/** Those lines in a value, also when one was cut off. */
export function placeholdersIn(value: unknown): ReadonlySet<string> {
  return new Set(JSON.stringify(value)?.match(/\[(?:text|hidden): [0-9]+[^\]"]*/gu));
}

/** As Unicode counts them: an emoji is one, and not two as in `length`. */
function charactersIn(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The object or the list that a string holds. Some models wrap it twice, so it can be a string again. */
function fromJson(text: string): unknown {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (!/[0-9]{16}/u.test(text)) return value;
    // A number that would be rounded goes on as text, unless it stands inside a string: then it is text already.
    let isInString = false;
    return JSON.parse(
      text.replace(/\\[\s\S]|"|(?<![\w.+-])-?[0-9]{16,}(?![0-9.eE])/gu, (part) => {
        if (part === '"') isInString = !isInString;
        return isInString || /^["\\]/u.test(part) || Number.isSafeInteger(Number(part))
          ? part
          : `"${part}"`;
      })
    );
  } catch {
    return undefined;
  }
}
