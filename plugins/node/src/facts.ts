/**
 * What the rules in Enforra may know about the texts that stay here: a yes or a no to each of these questions.
 *
 * What was found, and where, is told to nobody. Every pattern goes through a text once, from the beginning to the end,
 * because a text can have millions of characters.
 */

export type Facts = Record<
  | "contains_credentials"
  | "contains_secrets"
  | "contains_payment_card"
  | "contains_bank_account"
  | "contains_government_id",
  boolean
>;

export function factsAbout(texts: readonly string[]): Facts {
  const credentials = texts.some(hasCredentials);
  return {
    contains_credentials: credentials,
    contains_secrets: credentials, // some rules use this name and some the other
    contains_payment_card: texts.some(hasPaymentCard),
    contains_bank_account: texts.some(hasIban),
    contains_government_id: texts.some(hasUsSocialSecurityNumber)
  };
}

// Keys and passwords -------------------------------------------------------------------------------------------------

const KEYS: readonly RegExp[] = [
  /-{5}BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-{5}/u,
  new RegExp(
    `(?<![A-Za-z0-9])(?:${[
      "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])", // AWS
      "gh[opsur]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{30}|glpat-[A-Za-z0-9_-]{20}",
      "xox[a-z]-(?=[A-Za-z-]{0,9}[0-9])[A-Za-z0-9-]{10}", // Slack
      "AIza[A-Za-z0-9_-]{35}", // Google
      "sk-(?=[A-Za-z_-]{0,40}[0-9])[A-Za-z0-9_-]{20}", // OpenAI, Anthropic
      "[rs]k_live_[A-Za-z0-9]{16}", // Stripe
      "SG\\.[A-Za-z0-9_-]{16,64}\\.[A-Za-z0-9_-]{16}", // SendGrid
      "npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50}|enf_[a-z]{2,10}_[A-Za-z0-9_-]{16}"
    ].join("|")})`,
    "u"
  ),
  // JSON web tokens.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8}/u,
  // "api_key = 8f3a...", "Authorization: Bearer 8f3a...": a long value with a digit in it. "apiKey: string" is none.
  new RegExp(
    "(?:(?:api|access|auth|client|private|secret)[ _-]?(?:access[ _-]?)?(?:key|secret|token)" +
      "[\"'`*\\\\]{0,4}[ \\t]{0,3}(?::=|=>|[:=])[ \\t\"'`*\\\\]{0,6}|\\bbearer[ \\t]{1,3})" +
      "(?![/~.]|process\\.|os\\.)(?=[A-Za-z_/+.~-]{0,60}[0-9])[A-Za-z0-9_/+.~-]{16}",
    "iu"
  ),
  // postgres://app:hunter2@db.example.com
  /:\/\/[^\s/:@]{1,100}:(?![$<{[*%]|(?:password|passwort|pass|pwd|secret)@)[^\s/@]{1,100}@(?!localhost|127\.)/iu
];

/** "password: hunter2", "Passwort ist hunter2", "DB_PASSWORD=hunter2", '"pwd": "hunter2"', "<b>Password:</b> hunter2". */
const PASSWORD = new RegExp(
  "(?:pass(?:word|wort|wd|phrase|code)|kennwort|pwd)" +
    "(?<join>[\"'`*\\\\]{0,4}[ \\t]{0,3}(?::=|=>|[:=])|[ \\t]{1,3}(?:is|ist|lautet)[ \\t:])" +
    "(?<quote>(?:[ \\t\"'`*\\\\]|</?[a-z]{1,10}>|&nbsp;){0,8})" +
    "(?!https?://)(?=(?<value>[\\p{L}\\p{N}][^\\s\"'`<>,;(){}\\[\\]|&]{0,63})(?<rest>[^\\r\\n]{0,12}))",
  "giu"
);
/** What stands there in code, in forms and in sentences about passwords. */
const NO_PASSWORD: ReadonlySet<string> = new Set(
  `string str text varchar char bool boolean int integer number any unknown
  object none null nil undefined empty true false yes no on off ok n/a required optional missing invalid incorrect wrong
  expired changed unchanged updated reset hidden redacted masked secret token key value input data user encrypted pw here
  below above xxx xxxx xxxxxxxx erforderlich falsch geändert`.split(/\s+/u)
);

/** Private keys, well-known kinds of keys, and passwords that are written as such. */
export function hasCredentials(text: string): boolean {
  return KEYS.some((pattern) => pattern.test(text)) || some(text.matchAll(PASSWORD), isPassword);
}

/** Rather misses an odd password than finds one in every line of code, or in "password: see below". */
function isPassword({
  groups: { join = "", quote = "", value = "", rest = "" } = {}
}: RegExpMatchArray): boolean {
  const word = value.replace(/(?<![.:!?])[.:!?]+$/u, "").toLowerCase();
  if (NO_PASSWORD.has(word)) return false;
  // hunter2, but not sha256(...)
  if (/\p{L}/u.test(word) && /[0-9!#$%*+?@^~]/u.test(word))
    return word.length >= 4 && !/^[([]/u.test(rest);
  // Only letters or only digits, such as "swordfish": in code that is the name of something else.
  if (!/[:=]/u.test(join) || /pass|pwd|hash/u.test(word) || /^[0-9]{1,3}$/u.test(word))
    return false;
  if (/["'`]/u.test(quote)) return /^["'`\\]/u.test(rest);
  if (/\s=$/u.test(join) || value.endsWith("?")) return false;
  return rest.trim() === "" || value.endsWith(".") || /^(?:<\/|<br|[;&]\S)/u.test(rest);
}

// Numbers ------------------------------------------------------------------------------------------------------------

/**
 * In one piece or in the groups that are printed on cards, and what may be the last digits of a long one. Not a part of an
 * amount, a phone number or an IBAN.
 */
const CARD_NUMBER = new RegExp(
  "(?<![0-9+])(?<![0-9][.,])(?<![A-Z]{2})(?<![A-Z]{2}[0-9]{2}[ \\u00a0])(?=" +
    "([2-6](?:[0-9]{12,18}|[0-9]{3}[ \\u00a0-][0-9]{6}[ \\u00a0-][0-9]{4,5}" +
    "|[0-9]{3}(?:[ \\u00a0-][0-9]{4}){2}[ \\u00a0-][0-9]{1,4}))(?![0-9])([ \\u00a0-][0-9]{1,3}(?![0-9]))?)[0-9]",
  "gu"
);
/** Visa, Mastercard, American Express, Diners Club, Discover, JCB, UnionPay, Maestro: how they begin, how long they are. */
const CARD_KINDS = new RegExp(
  `^(?:${[
    "4(?:[0-9]{12}|[0-9]{15}|[0-9]{18})",
    "(?:5[1-5][0-9]{2}|222[1-9]|22[3-9][0-9]|2[3-6][0-9]{2}|27[01][0-9]|2720)[0-9]{12}",
    "3[47][0-9]{13}|3(?:0[0-5]|[689][0-9])[0-9]{11}",
    "(?:6011|64[4-9][0-9]|65[0-9]{2}|35(?:2[89]|[3-8][0-9]))[0-9]{12}(?:[0-9]{3})?",
    "62[0-9]{14,17}|(?:5018|5020|5038|5893|6304|6759|676[1-3])[0-9]{9,15}"
  ].join("|")})$`,
  "u"
);

export function hasPaymentCard(text: string): boolean {
  return some(
    text.matchAll(CARD_NUMBER),
    ([, number = "", more = ""]) => isCard(number) || (more !== "" && isCard(number + more))
  );
}

function isCard(number: string): boolean {
  const digits = number.replace(/[^0-9]/gu, "");
  if (!CARD_KINDS.test(digits)) return false;
  // The check by Luhn: every second digit from the right counts twice, as 14 = 1 + 4, and the sum ends in 0.
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

const IBAN =
  /(?<![A-Za-z0-9])(?=([A-Za-z]{2}[0-9]{2}(?:[ \u00a0]?[A-Za-z0-9]){11,30}))[A-Za-z]{2}[0-9]{2}/gu;
/** How long an IBAN of each country is. */
const IBAN_LENGTHS: ReadonlyMap<string, number> = new Map(
  `AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21
  CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22
  IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18
  NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29
  VA22 VG24 XK20 YE30`
    .split(/\s+/u)
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))])
);

export function hasIban(text: string): boolean {
  return some(text.matchAll(IBAN), ([, start = ""]) => isIban(start.toUpperCase()));
}

/** `text` begins like one. More can follow behind it, after a space. */
function isIban(text: string): boolean {
  const length = IBAN_LENGTHS.get(text.slice(0, 2));
  if (length === undefined) return false;
  const number = text
    .split(/[ \u00a0]/u)
    .reduce((start, group) => (start.length < length ? start + group : start), "");
  if (number.length !== length) return false;
  // The check by ISO 13616: the first four characters go to the end, letters become numbers, and 1 remains.
  const remainder = [...number.slice(4), ...number.slice(0, 4)].reduce(
    (rest, character) => Number(`${rest}${parseInt(character, 36)}`) % 97,
    0
  );
  return remainder === 1;
}

/** 123-45-6789, without the ranges that nobody has. */
const US_SOCIAL_SECURITY_NUMBER =
  /(?<![0-9])(?<![0-9]-)(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9]|-[0-9])/u;

export function hasUsSocialSecurityNumber(text: string): boolean {
  return US_SOCIAL_SECURITY_NUMBER.test(text);
}

/** Stops at the first one, so that not all of them have to be kept. */
function some<Item>(items: Iterable<Item>, isOne: (item: Item) => boolean): boolean {
  for (const item of items) if (isOne(item)) return true;
  return false;
}
