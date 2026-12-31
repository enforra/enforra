/**
 * Asks Enforra about every tool call of a coding agent before it runs. The agent is Claude Code or Codex.
 *
 * It starts this file for each event and hands the event over as JSON on stdin. This file never allows a call by itself:
 * when Enforra allows it, this file stays silent, and the agent's own permission rules decide as they always do.
 *
 * A few files without dependencies, so that you can read everything that runs on your computer. Needs Node.js 20.
 * claude-code.mjs and codex.mjs say what is special about each agent. scripts.mjs looks into the scripts that a command
 * starts.
 *
 * Texts, such as the content of a file or a message, are not sent. What counts as one is under "What stays here".
 */
import { createHash, createHmac } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import * as claudeCode from "./claude-code.mjs";
import * as codex from "./codex.mjs";
import { lookIntoScripts } from "./scripts.mjs";

const VERSION = "0.3.1";
const POLL_MS = 2_000;
const MAX_BODY_BYTES = 128 * 1024; // the most Enforra reads in one request
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const agent = process.argv[2] === "codex" ? codex : claudeCode; // hooks.json starts this file for the one, codex.json for the other

// Your settings. The key, the address and the sent log can also come from variables that our other packages use. But
// ENFORRA_AGENT_KEY and ENFORRA_AGENT_ENVIRONMENT are left alone: they name the agent you build, not this one.
const option = (name, otherwise = "") => (agent.setting(name) || otherwise).trim();
const API_KEY = option("API_KEY", process.env.ENFORRA_API_KEY);
const API_BASE = withoutSlash(
  option("API_BASE", process.env.ENFORRA_API_BASE || "https://api.enforra.com")
);
const AGENT_KEY = option("AGENT_KEY", agent.KEY);
const ENVIRONMENT = option("ENVIRONMENT", "development");
const CHECK_READS = !/^(?:false|no|off|0)$/iu.test(option("CHECK_READS", "true"));
const APPROVAL_MINUTES = minutesIn(option("APPROVAL_MINUTES"));
const HIDE = namesIn(option("HIDE"), "or the last word"); // "customer.iban" hides every iban
const SEND = namesIn(option("SEND"));
const SENT_LOG = option("SENT_LOG", process.env.ENFORRA_SENT_LOG).replace(
  /^~(?=[/\\])/u,
  homedir()
);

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

/** The argument that says best what a call is about. Enforra shows it in its lists and to the person who approves. */
const TARGET_ARGUMENTS = [
  "command",
  "file_path",
  "notebook_path",
  "url",
  "query",
  "pattern",
  "skill",
  "description"
];

/** Enforra did not give a usable answer. The message says why. */
class NoAnswer extends Error {}

let sentLogProblem; // why the sent log could not be written

try {
  const event = await json(process.stdin);
  agent.tell(await withWarning(event, await handle(event)));
} catch (problem) {
  // Exit code 2 stops the call. Any other one would let it through.
  process.stderr.write(
    `Blocked by Enforra: the check itself failed (${oneLine(problem?.message)}).`
  );
  process.exitCode = 2;
}

// The events ----------------------------------------------------------------------------------------------------------

/** What to say about an event: a refusal, the arguments a rule has changed, a warning for you, or nothing. */
function handle(event) {
  switch (event.hook_event_name) {
    case "PreToolUse":
    case "PreSkillShellCommand": // a command that runs while a skill loads
      return isChecked(event.tool_name) ? check(event) : undefined;
    // The rest only tells Enforra something. It never stops or disturbs anything.
    case "PostToolUse":
      return report(event, "executed").catch(() => undefined);
    case "PostToolUseFailure":
      return report(event, "failed").catch(() => undefined);
    case "SessionStart": // in the background, nobody waits for it
      return Promise.allSettled([introduceNewTools("Bash"), forgetOldNotes()]).then(
        () => undefined
      );
    default:
      return undefined;
  }
}

function isChecked(tool) {
  return !agent.NOT_CHECKED.has(tool) && (CHECK_READS || !agent.READS.has(tool));
}

/** Returns nothing when the agent may go on as usual. */
async function check(event) {
  const { tool, input, texts: left = [], problem } = callIn(event);
  const { sent, texts, names } = withoutTexts(tool, input);
  const summary = targetSummary(input, sent);
  const script = await factsAboutScripts(event);
  let decision;
  let effective;
  try {
    await introduceNewTools(tool, serverOf(event));
    decision = await ask("POST", "/v1/decide", {
      agent_key: AGENT_KEY,
      tool_name: toolId(tool),
      args_summary: { ...sent, ...summary },
      context: { ...contextOf(event), ...factsAbout([...texts, ...left]), script }
    });
    effective = { ...record(decision.effective_args ?? sent) };
  } catch (failure) {
    if (!(failure instanceof NoAnswer)) throw failure;
    return agent.READS.has(tool)
      ? { warning: `Enforra did not check this call of ${tool}. ${failure.message}` }
      : refuse(`no decision, so the call did not run. ${failure.message}`);
  }
  const { runtime_event_id: eventId, approval_binding_digest: binding } = decision;
  const needsApproval = decision.should_execute !== true;
  if (needsApproval && (decision.decision !== "require_approval" || !eventId || !binding)) {
    return refuse(decision.reason || "a rule does not allow this action.");
  }
  if (problem && decision.enforcement_mode !== "observe") return refuse(problem);

  for (const name of Object.keys(summary)) delete effective[name]; // the tool does not know it
  const changed = isDeepStrictEqual(effective, sent)
    ? undefined
    : restore(input, sent, effective, names);
  if (changed) {
    const lost = nameOfLostText(changed, input);
    if (lost !== undefined) {
      const where = [...names.values()].includes(lost) ? "an argument" : `"${lost}"`; // the name can be a text itself
      return refuse(
        `a rule changed the arguments, and the text in ${where} could not be put back.`
      );
    }
    const reason = agent.cannotChange(event, decision);
    if (reason) return refuse(reason); // before a person is asked for nothing
  }

  if (needsApproval) {
    const reason = await waitForApproval(eventId, binding);
    if (reason) return refuse(reason);
  }
  // The decision is about the script as it was. Somebody may have taken minutes for a yes, and the file can be another one by now.
  if (
    decision.enforcement_mode !== "observe" &&
    !isDeepStrictEqual(await factsAboutScripts(event, changed), script)
  ) {
    if (needsApproval)
      await tellResult(eventId, binding, "failed", "ScriptChanged").catch(() => undefined);
    return refuse(
      "the script changed after it was checked, so the call did not run. Run it again to check the new one."
    );
  }
  if (needsApproval) await rememberCall(event.tool_use_id, { eventId, binding });

  // Nobody shows you what a hook says while a subagent works. The next call of the main conversation tells you.
  if (wasNotChecked(decision) && !event.agent_id && (await isFirstInSession(event.session_id))) {
    return {
      warning:
        `Enforra: the actions of this month are used up. This project only watches, so ${agent.NAME} goes on, but ` +
        "Enforra neither checks nor records its calls until there are new actions."
    };
  }
  return changed && { changed };
}

/**
 * When the arguments of a model are no valid JSON, because they were cut off for example, Codex hands them over as one
 * text. Nobody can tell what is a message in there. So all of it stays here, and the call stops under protection.
 */
function callIn(event) {
  const { tool_input: given } = event;
  if (given === undefined || given === null || isObject(given)) return agent.callIn(event);
  const { tool } = agent.callIn({ ...event, tool_input: {} });
  return {
    tool,
    input: {},
    texts: [typeof given === "string" ? given : JSON.stringify(given)],
    problem: "the arguments are not a JSON object, so they could not be checked."
  };
}

/**
 * With no actions left, a project that only watches lets every call run. Only a checked call gets an event. The quota
 * warning alone is no sign of it: that comes already when most of the month is used.
 */
function wasNotChecked(decision) {
  return (
    decision.quota_warning === true &&
    !decision.runtime_event_id &&
    decision.should_execute === true
  );
}

/** Returns why the call must not run, or nothing once a person approved it and the approval is used up. */
async function waitForApproval(eventId, binding) {
  const deadline = performance.now() + APPROVAL_MINUTES * 60_000;
  const path = `/v1/decide/${encodeURIComponent(eventId)}`;
  try {
    for (;;) {
      const status = await ask("GET", `${path}/status`).catch((problem) => {
        if (problem instanceof NoAnswer && performance.now() < deadline) return {}; // asked again until the time is up
        throw problem;
      });
      if (status.approved === true) {
        if (status.approval_binding_digest !== binding)
          return "the approval belongs to another action.";
        break;
      }
      if (status.approval_status === "expired")
        return "the request for approval expired before anyone answered.";
      if ([status.status, status.approval_status].includes("rejected"))
        return "a reviewer rejected this action.";
      if (performance.now() >= deadline)
        return `nobody approved this action within ${APPROVAL_MINUTES} minutes.`;
      await sleep(POLL_MS);
    }
    const claim = await ask("POST", `${path}/claim`, { approval_binding_digest: binding });
    return claim.claimed === true ? undefined : "the approval could not be used.";
  } catch (problem) {
    if (!(problem instanceof NoAnswer)) throw problem;
    return `the approval could not be used. ${problem.message}`;
  }
}

function refuse(reason) {
  return { refusal: `Blocked by Enforra: ${oneLine(reason)}` };
}

/** Tells you once in each session that the sent log does not work. In a subagent you would not see it. */
async function withWarning(event, answer = {}) {
  if (!sentLogProblem || event.hook_event_name !== "PreToolUse" || event.agent_id) return answer;
  if (!(await isFirstInSession(`sent log ${event.session_id}`))) return answer;
  const warning = `What is sent to Enforra cannot be written to ${SENT_LOG}. ${oneLine(sentLogProblem.message)}`;
  return { ...answer, warning: [answer.warning, warning].filter(Boolean).join(" ") };
}

/** Tells Enforra how an approved call went. Never what it returned. */
async function report(event, status) {
  const file = callFile(event.tool_use_id);
  const call = await readJson(file);
  if (!call) return; // most calls need no approval
  await rm(file, { force: true });
  await tellResult(
    call.eventId,
    call.binding,
    status,
    status === "failed" ? (/^Exit code \d+/u.exec(event.error)?.[0] ?? "ToolError") : undefined
  );
}

function tellResult(eventId, binding, status, problem) {
  return ask("POST", `/v1/decide/${encodeURIComponent(eventId)}/result`, {
    status,
    approval_binding_digest: binding,
    error_message: problem
  });
}

// What stays here -----------------------------------------------------------------------------------------------------

/**
 * The arguments as Enforra gets them, and the texts that stay here. In place of a text, Enforra gets a line such as
 * "[text: 412 characters, fingerprint 9f86d081884c7d65]". For each value, the first of these decides:
 *
 * 1. It is a private argument, or its name is in "hide": it stays here.
 * 2. Its name is in "send": it is sent.
 * 3. Rules have to read it, such as a command, a path or an address: it is sent.
 * 4. Its name says that it is a text, such as "body" or "comment": it stays here.
 * 5. It looks like a text, with more than 120 characters or more than one line: it stays here.
 * 6. Everything else is sent: names, amounts, ids, titles, switches.
 */
function withoutTexts(tool, input) {
  const hide = new Set([...HIDE, ...(agent.PRIVATE_ARGUMENTS[tool] ?? [])]);
  const own = agent.LABELS[tool];
  const label = hide.has(own) || SEND.has(own) ? undefined : own; // what you say counts more
  const texts = [];
  const names = new Map(); // names that are texts themselves, by what was sent instead

  /** With the fingerprint, Enforra can tell two texts apart. Without the API key nobody can guess the text from it. */
  function keep(kind, text) {
    texts.push(text);
    return `[${kind}: ${charactersIn(text)} characters, fingerprint ${keyedHash(text)}]`;
  }

  /** `name` is as sameName() writes it. `wanted` says that the value is part of something in "send". */
  function withoutTextsIn(value, name, wanted) {
    if (hide.has(name))
      return keep("hidden", typeof value === "string" ? value : JSON.stringify(value));
    const open = wanted || SEND.has(name);
    if (Array.isArray(value)) return value.map((item) => withoutTextsIn(item, name, open)); // an item has the name of its list
    if (typeof value === "object" && value !== null)
      return each(value, (key) => nameInside(name, key), open);
    if (typeof value !== "string" || (open && hide.size === 0)) return value;
    // A string can hold more arguments as JSON. But the content of a file is a text, also when the file is JSON.
    const inner = isNamedAsText(name) && !open ? undefined : fromJson(value);
    if (inner !== undefined) return JSON.stringify(withoutTextsIn(inner, name, open));
    return isText(name, value) && !open ? keep("text", value) : value;
  }

  function each(object, nameOf, open) {
    return Object.fromEntries(
      Object.entries(object).map(([key, item]) => [
        keyFor(key, open),
        withoutTextsIn(item, nameOf(key), open)
      ])
    );
  }

  function nameInside(name, key) {
    const own = key.length > LONGEST_VALUE ? "" : sameName(key);
    return meaningOf(own) !== "" || hide.has(own) || SEND.has(own) ? own : name;
  }

  /** Even the name of a value can be a text, such as the sentence a translation belongs to. */
  function keyFor(key, open) {
    if (open || !looksLikeText(key)) return key;
    const sent = keep("text", key);
    names.set(sent, key);
    return sent;
  }

  return {
    sent: each(input, (key) => (key === label ? "label" : nameInside("", key)), false),
    texts,
    names
  };
}

/** Rules 3 to 6. */
function isText(name, value) {
  if (value === "" || /^https?:\/\/\S+$/u.test(value)) return false;
  if (isNamedAsText(name)) return true;
  const plain = meaningOf(name);
  if (EMAILS.has(lastWord(plain))) return !areAddresses(value);
  if (READ_BY_RULES.has(plain) || READ_BY_RULES_AS_LAST_WORD.has(lastWord(plain))) return false;
  return looksLikeText(value);
}

function isNamedAsText(name) {
  return TEXTS.has(lastWord(meaningOf(name))) || PARTS_OF_FILES.has(name);
}

/**
 * Spaces and line breaks around a value and invisible characters do not count, because Enforra ignores them too when it
 * compares a value with a rule. With them, an agent could hide the table "customers" from a rule that blocks it.
 */
function looksLikeText(given) {
  const value = given.replace(/\p{Cf}/gu, "").trim();
  return /[\n\r\u2028\u2029]/u.test(value) || charactersIn(value) > LONGEST_VALUE;
}

/** Each part is an address, perhaps with a name of a few words before it: Jane van der Berg <jane@example.com>. */
function areAddresses(value) {
  const parts = value.replace(/"[^"\r\n]*"/gu, "").split(/[,;\r\n]+/u); // "Berg, Jane" <jane@example.com>
  return parts.every(
    (part) =>
      /^\s*(?:\S+\s+){0,5}<?[^\s@<>]+@[^\s@<>]+>?\s*$/u.test(part) ||
      part.split(/\s+/u).every((word) => word === "" || word.includes("@"))
  );
}

/** emailBody, email-body and EMAIL_BODY are one name: email_body. */
function sameName(name) {
  const split = name.replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, "_");
  return (
    split
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_|_$/gu, "")
      .toLowerCase() || name
  );
}

function lastWord(name) {
  return name.slice(name.lastIndexOf("_") + 1);
}

/** The name without an end that says nothing. Nothing is left of "en", of "2" and of "$". */
function meaningOf(name) {
  const end = `(?:(?:^|_)(?:${SAY_NOTHING}|(?:${LANGUAGES})(?:_(?:${REGIONS}))?)|(?:^|_|(?<=[a-z]))[0-9]+)+$`;
  return /\p{L}/u.test(name) ? name.replace(new RegExp(end, "u"), "") : "";
}

/** As Unicode counts them: an emoji is one, and not two as in `length`. */
function charactersIn(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The object or the list that a string holds. Some models wrap it twice, so it can be a string again. */
function fromJson(text) {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  try {
    const value = JSON.parse(text);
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

/** The other way round: your values wherever Enforra left them as they were, and Enforra's values elsewhere. */
function restore(original, sent, effective, names) {
  if (isDeepStrictEqual(sent, effective)) return original;
  if (
    Array.isArray(original) &&
    Array.isArray(sent) &&
    Array.isArray(effective) &&
    effective.length <= sent.length
  ) {
    return effective.map((value, index) => restore(original[index], sent[index], value, names));
  }
  if (isObject(original) && isObject(sent) && isObject(effective)) {
    return Object.fromEntries(
      Object.entries(effective).map(([name, value]) => {
        const own = names.get(name) ?? name;
        return [
          own,
          Object.hasOwn(sent, name) ? restore(original[own], sent[name], value, names) : value
        ];
      })
    );
  }
  return effective;
}

/** A tool never runs with "[text: 412 characters, ...]" in place of a text, whatever Enforra sent back. */
function nameOfLostText(changed, input) {
  const placeholdersIn = (value) =>
    JSON.stringify([value]).match(/\[(?:text|hidden): [0-9]+[^\]"]*/gu) ?? [];
  return Object.keys(changed).find((name) => {
    const before = placeholdersIn({ [name]: input[name] });
    return placeholdersIn({ [name]: changed[name] }).some(
      (placeholder) => !before.includes(placeholder)
    );
  });
}

// What Enforra gets to know -------------------------------------------------------------------------------------------

/** One line about the call. Never a text or a hidden value: only what is sent anyway. */
function targetSummary(input, sent) {
  const name = TARGET_ARGUMENTS.find(
    (candidate) =>
      input[candidate] &&
      (typeof input[candidate] === "string" || isListOfFiles(candidate, input[candidate])) &&
      isDeepStrictEqual(sent[candidate], input[candidate])
  );
  if (name === undefined || "targetSummary" in input) return {};
  const target =
    typeof input[name] === "string"
      ? input[name]
      : `${input[name].length} files: ${input[name].join(", ")}`;
  return { targetSummary: target.slice(0, 500) };
}

function isListOfFiles(name, value) {
  return (
    name === "file_path" && Array.isArray(value) && value.every((file) => typeof file === "string")
  );
}

/**
 * What the rules may know about the texts that stay here: a yes or a no to each of these questions. What was found, and
 * where, is told to nobody. Every pattern goes through a text once, because a file can have millions of characters.
 */
function factsAbout(texts) {
  if (texts.length === 0) return {};
  const credentials = texts.some(hasCredentials);
  const facts = {
    contains_credentials: credentials,
    contains_secrets: credentials, // some rules use this name and some the other
    contains_payment_card: texts.some(hasPaymentCard),
    contains_bank_account: texts.some(hasIban),
    contains_government_id: texts.some(hasUsSocialSecurityNumber)
  };
  return { content: facts, message: facts }; // rules about emails and chats look for the same facts under "message"
}

/**
 * What the scripts do that a command starts: a yes or a no to each question (scripts.mjs), and nothing when it starts none.
 * With the fingerprint, Enforra can tell whether two calls ran the same files. No line of a script is sent.
 */
async function factsAboutScripts(
  { tool_name: tool, tool_input: own, cwd, tool_target_is_remote: isRemote },
  { command } = own ?? {}
) {
  const shell = agent.SHELLS[tool];
  if (!shell || typeof command !== "string") return undefined;
  const found = await lookIntoScripts({
    command,
    folder: cwd ?? process.cwd(),
    isPowerShell: shell === "powershell"
  });
  // Codex can run a command on another computer. Then the file that was read here is not the one that runs.
  return (
    found && {
      ...found.facts,
      ...(isRemote && { not_read: true }),
      fingerprint: keyedHash(found.seen)
    }
  );
}

/** Private keys, well-known kinds of keys, and passwords that are written as such. */
function hasCredentials(text) {
  const keys = [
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
  // "password: hunter2", "Passwort ist hunter2", "DB_PASSWORD=hunter2", '"pwd": "hunter2"', "<b>Password:</b> hunter2".
  const password = new RegExp(
    "(?:pass(?:word|wort|wd|phrase|code)|kennwort|pwd)" +
      "(?<join>[\"'`*\\\\]{0,4}[ \\t]{0,3}(?::=|=>|[:=])|[ \\t]{1,3}(?:is|ist|lautet)[ \\t:])" +
      "(?<quote>(?:[ \\t\"'`*\\\\]|</?[a-z]{1,10}>|&nbsp;){0,8})" +
      "(?!https?://)(?=(?<value>[\\p{L}\\p{N}][^\\s\"'`<>,;(){}\\[\\]|&]{0,63})(?<rest>[^\\r\\n]{0,12}))",
    "giu"
  );
  return keys.some((pattern) => pattern.test(text)) || some(text.matchAll(password), isPassword);
}

/** Rather misses an odd password than finds one in every line of code, or in "password: see below". */
function isPassword({ groups: { join: joined, quote, value, rest } }) {
  // What stands there in code, in forms and in sentences about passwords.
  const none =
    words(`string str text varchar char bool boolean int integer number any unknown object none null nil undefined
    empty true false yes no on off ok n/a required optional missing invalid incorrect wrong expired changed unchanged updated
    reset hidden redacted masked secret token key value input data user encrypted pw here below above xxx xxxx xxxxxxxx
    erforderlich falsch geändert`);
  const word = value.replace(/(?<![.:!?])[.:!?]+$/u, "").toLowerCase();
  if (none.has(word)) return false;
  // hunter2, but not sha256(...)
  if (/\p{L}/u.test(word) && /[0-9!#$%*+?@^~]/u.test(word))
    return word.length >= 4 && !/^[([]/u.test(rest);
  // Only letters or only digits, such as "swordfish": in code that is the name of something else.
  if (!/[:=]/u.test(joined) || /pass|pwd|hash/u.test(word) || /^[0-9]{1,3}$/u.test(word))
    return false;
  if (/["'`]/u.test(quote)) return /^["'`\\]/u.test(rest);
  if (/\s=$/u.test(joined) || value.endsWith("?")) return false;
  return rest.trim() === "" || value.endsWith(".") || /^(?:<\/|<br|[;&]\S)/u.test(rest);
}

function hasPaymentCard(text) {
  // In one piece or in the groups that are printed on cards, and what may be the last digits of a long one. Not a part of
  // an amount, a phone number or an IBAN.
  const numbers = new RegExp(
    "(?<![0-9+])(?<![0-9][.,])(?<![A-Z]{2})(?<![A-Z]{2}[0-9]{2}[ \\u00a0])(?=" +
      "([2-6](?:[0-9]{12,18}|[0-9]{3}[ \\u00a0-][0-9]{6}[ \\u00a0-][0-9]{4,5}" +
      "|[0-9]{3}(?:[ \\u00a0-][0-9]{4}){2}[ \\u00a0-][0-9]{1,4}))(?![0-9])([ \\u00a0-][0-9]{1,3}(?![0-9]))?)[0-9]",
    "gu"
  );
  return some(
    text.matchAll(numbers),
    ([, number, more]) => isCard(number) || (more && isCard(number + more))
  );
}

function isCard(number) {
  const digits = number.replace(/[^0-9]/gu, "");
  // Visa, Mastercard, American Express, Diners Club, Discover, JCB, UnionPay, Maestro: how they begin, how long they are.
  const kinds = new RegExp(
    `^(?:${[
      "4(?:[0-9]{12}|[0-9]{15}|[0-9]{18})",
      "(?:5[1-5][0-9]{2}|222[1-9]|22[3-9][0-9]|2[3-6][0-9]{2}|27[01][0-9]|2720)[0-9]{12}",
      "3[47][0-9]{13}|3(?:0[0-5]|[689][0-9])[0-9]{11}",
      "(?:6011|64[4-9][0-9]|65[0-9]{2}|35(?:2[89]|[3-8][0-9]))[0-9]{12}(?:[0-9]{3})?",
      "62[0-9]{14,17}|(?:5018|5020|5038|5893|6304|6759|676[1-3])[0-9]{9,15}"
    ].join("|")})$`,
    "u"
  );
  if (!kinds.test(digits)) return false;
  // The check by Luhn: every second digit from the right counts twice, as 14 = 1 + 4, and the sum ends in 0.
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

function hasIban(text) {
  // How long an IBAN of each country is.
  const lengths =
    words(`AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28
    EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20
    LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29
    RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30`);
  const byCountry = new Map(
    [...lengths].map((entry) => [entry.slice(0, 2), Number(entry.slice(2))])
  );
  const starts = text.matchAll(
    /(?<![A-Za-z0-9])(?=([A-Za-z]{2}[0-9]{2}(?:[ \u00a0]?[A-Za-z0-9]){11,30}))[A-Za-z]{2}[0-9]{2}/gu
  );
  return some(starts, ([, start]) =>
    isIban(start.toUpperCase(), byCountry.get(start.slice(0, 2).toUpperCase()))
  );
}

/** `text` begins like one. More can follow behind it, after a space. */
function isIban(text, length = 0) {
  const number = text
    .split(/[ \u00a0]/u)
    .reduce((start, group) => (start.length < length ? start + group : start), "");
  if (length === 0 || number.length !== length) return false;
  // The check by ISO 13616: the first four characters go to the end, letters become numbers, and 1 remains.
  return (
    [...number.slice(4), ...number.slice(0, 4)].reduce(
      (rest, character) => Number(`${rest}${parseInt(character, 36)}`) % 97,
      0
    ) === 1
  );
}

/** 123-45-6789, without the ranges that nobody has. */
function hasUsSocialSecurityNumber(text) {
  return /(?<![0-9])(?<![0-9]-)(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9]|-[0-9])/u.test(
    text
  );
}

function contextOf(event) {
  const server = serverOf(event)?.slice(0, 256);
  return {
    environment: ENVIRONMENT.slice(0, 256),
    workflow_run_id: event.session_id,
    working_directory: event.cwd,
    permission_mode: event.permission_mode,
    subagent: event.agent_type,
    skill: event.command_name,
    mcp_server_key: server,
    mcp_server_name: server,
    mcp_tool: mcpNamesIn(event).tool?.slice(0, 256),
    enforra_guard: { version: 1, placement: "execution_boundary" }
  };
}

function serverOf(event) {
  return event.mcp_server?.name ?? mcpNamesIn(event).server;
}

/** mcp__github__create_issue is the tool create_issue of the server github. */
function mcpNamesIn({ tool_name: name }) {
  const [, server, ...tool] = name.startsWith("mcp__") ? name.split("__") : [];
  return { server, tool: server && tool.join("__") };
}

/** The name of a tool in the characters Enforra accepts. */
function toolId(name) {
  const cleaned = name.replace(/[^A-Za-z0-9._:-]/gu, "_");
  // Without a fingerprint, all tools with Chinese names would be "____", and share their rules.
  if (/(?![\x00-\x7F])[\p{L}\p{N}]/u.test(name))
    return `${cleaned.slice(0, 119)}-${shortHash(name).slice(0, 8)}`;
  return cleaned.length <= 128 ? cleaned : `${cleaned.slice(0, 111)}-${shortHash(cleaned)}`;
}

/** Tells Enforra about a tool before its first check. When that fails, the check simply goes on. */
async function introduceNewTools(tool, mcpServer) {
  const { since, names } = await introducedTools();
  if (names.includes(tool) || !API_KEY) return;
  // Nobody tells a hook what an MCP tool is for. The names of the tool and its server have to do.
  const tools = tool in agent.TOOLS ? agent.TOOLS : { [tool]: undefined };
  try {
    await ask(
      "POST",
      "/v1/agent-capabilities/register",
      {
        agent: { key: AGENT_KEY, name: AGENT_KEY, environment: ENVIRONMENT.slice(0, 64) },
        source: "sdk",
        tools: Object.entries(tools).map(([name, description]) => ({
          name: toolId(name),
          display_name: name.slice(0, 128),
          description,
          system: (mcpServer ?? agent.NAME).slice(0, 128),
          environment: ENVIRONMENT.slice(0, 64)
        }))
      },
      5_000
    );
    await writeJson(toolsFile(), { since, names: [...new Set([...names, ...Object.keys(tools)])] });
  } catch {
    // Tried again with the next call. Until then a rule about a kind of action may miss this tool.
  }
}

/** One request. Throws NoAnswer with one readable line for everything that is not a JSON object. */
async function ask(method, path, body, timeoutMs = 10_000) {
  if (!API_KEY) {
    throw new NoAnswer(agent.NO_KEY);
  }
  const text = body && JSON.stringify(body);
  if (text && Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw new NoAnswer("The arguments are too large to check, Enforra reads up to 128 KB.");
  }
  await writeDown(method, path, text);
  let response;
  let answer;
  try {
    response = await fetch(API_BASE + path, {
      method,
      body: text,
      redirect: "manual", // a redirect would carry the API key to another address
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "user-agent": `enforra-guard-${agent.KEY}/${VERSION}`,
        "x-enforra-constraint-version": "1"
      }
    });
    answer = await response.text();
  } catch (problem) {
    throw new NoAnswer(
      problem.name === "TimeoutError"
        ? `Enforra did not answer within ${timeoutMs / 1000} seconds.`
        : `Enforra could not be reached at ${API_BASE} (${oneLine(problem.cause?.code ?? problem.message)}).`
    );
  }
  if (response.status === 401) {
    throw new NoAnswer(agent.WRONG_KEY);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new NoAnswer(
      `The address ${API_BASE} leads somewhere else. Check the address of Enforra.`
    );
  }
  let data;
  try {
    data = JSON.parse(answer);
  } catch {
    // Said below.
  }
  if (!response.ok)
    throw new NoAnswer(
      `Enforra answered ${response.status}: ${oneLine(data?.detail ?? response.statusText)}`
    );
  return record(data);
}

function record(value) {
  if (isObject(value)) return value;
  throw new NoAnswer("Enforra sent an answer that could not be read.");
}

/** For people who want to see for themselves: exactly what is sent, without the API key. */
async function writeDown(method, path, body = "null") {
  if (!SENT_LOG) return;
  const start = JSON.stringify({
    time: `${new Date().toISOString().slice(0, 19)}Z`,
    method,
    path
  }).slice(0, -1);
  await appendFile(SENT_LOG, `${start},"body":${body}}\n`, { mode: 0o600 }).catch((problem) => {
    sentLogProblem = problem;
  });
}

// Notes from one event to the next ------------------------------------------------------------------------------------

/** The tools Enforra knows. Forgotten after a day, in case somebody removed them in Enforra. */
async function introducedTools() {
  const noted = await readJson(toolsFile());
  return noted && Date.now() - noted.since < ONE_DAY_MS ? noted : { since: Date.now(), names: [] };
}

/** One list for each combination of address, key, agent and environment. */
function toolsFile() {
  return join(
    agent.NOTES,
    `tools-${keyedHash(JSON.stringify([API_BASE, AGENT_KEY, ENVIRONMENT]))}.json`
  );
}

/** An approved call is reported after it ran, by another process. This is what that one needs. */
function callFile(toolUseId) {
  return join(agent.NOTES, "calls", `${shortHash(toolUseId)}.json`);
}

async function rememberCall(toolUseId, call) {
  await writeJson(callFile(toolUseId), call).catch(() => undefined); // without it only the report is missing
}

/** Several calls run at once. Only one of them can create the file, and that one tells you. */
async function isFirstInSession(sessionId) {
  const file = join(agent.NOTES, "sessions", shortHash(String(sessionId)));
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (problem) {
    return problem.code !== "EEXIST"; // rather twice than never
  }
}

/** Approved calls that never ran, for example because you said no to Claude Code, and sessions of other days. */
async function forgetOldNotes() {
  for (const folder of ["calls", "sessions"]) {
    for (const name of await readdir(join(agent.NOTES, folder)).catch(() => [])) {
      const file = join(agent.NOTES, folder, name);
      if (Date.now() - (await stat(file)).mtimeMs > ONE_DAY_MS) await rm(file, { force: true });
    }
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Written to the side first: several calls run at once, and none may read half a file. */
async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${file}.${process.pid}`, file);
}

// ---------------------------------------------------------------------------------------------------------------------

function words(text) {
  return new Set(text.trim().split(/\s+/u));
}

/** What you entered in a setting: names, separated by commas. */
function namesIn(text, orLastWord) {
  const names = text.split(",").map((name) => name.trim());
  const more = orLastWord ? names.map((name) => name.slice(name.lastIndexOf(".") + 1)) : [];
  return new Set([...names, ...more].map(sameName).filter(Boolean));
}

/** "10" and "10m" are ten minutes. 60 are the most, and 5 when there is no number. */
function minutesIn(text) {
  const minutes = Number.parseFloat(text);
  return Number.isNaN(minutes) ? 5 : Math.min(Math.max(minutes, 0), 60);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stops at the first one, so that not all of them have to be kept. */
function some(items, isOne) {
  for (const item of items) if (isOne(item)) return true;
  return false;
}

function shortHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Different for each API key, and without the key nobody can tell what it was made of. */
function keyedHash(text) {
  return createHmac("sha256", API_KEY).update(text).digest("hex").slice(0, 16);
}

function withoutSlash(address) {
  let end = address.length;
  while (address[end - 1] === "/") end -= 1;
  return address.slice(0, end);
}

function oneLine(text) {
  return String(text).replace(/\s+/gu, " ").trim().slice(0, 500);
}
