/**
 * Runs a tool call only when Enforra allows it.
 *
 * The steps around a call (decide, wait for a person, compare, claim, run, report) are those of the Enforra SDK. This
 * file adds what a plugin needs on top: settings from the environment, short messages, and texts that stay private.
 *
 * Texts, such as the body of an email, are not sent. What counts as one is in texts.ts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Enforra, type CloudDecisionWaitResult, type CloudGuardResult } from "./sdk.js";
import { factsAbout } from "./facts.js";
import {
  cutterFor,
  factsAsSent,
  requestFacts,
  UNHEARD,
  withItsCaller,
  type Conversation
} from "./request.js";
import { factsAboutScripts, type Script } from "./scripts.js";
import { questionAbout, takeSecondLook, type SecondLook } from "./second-look.js";
import { fingerprint, Keeper, placeholdersIn, sameName } from "./texts.js";

export type Args = Record<string, unknown>;

export type GuardOptions = {
  /** A fixed name for this agent, such as "support-agent". Otherwise ENFORRA_AGENT_KEY. */
  agentKey?: string;
  /** Such as "production". Otherwise ENFORRA_AGENT_ENVIRONMENT, the `environment` in `context`, or "development". */
  environment?: string;
  /** Otherwise ENFORRA_API_KEY. */
  apiKey?: string;
  /** Otherwise ENFORRA_API_BASE, or https://api.enforra.com. */
  apiBase?: string;
  /** How long a call waits for a person. Otherwise ENFORRA_APPROVAL_WAIT_SECONDS, or 600. */
  approvalTimeoutSeconds?: number;
  /** Facts about every call that your rules look at, such as { team: 'billing' }. They are sent as they are. */
  context?: Args;
  /**
   * The folder on this computer in which your tools run commands, such as '.'. With it, the scripts that a command starts
   * are read here, and Enforra learns whether they delete data, read secrets, use the network or hide what they do.
   */
  commandFolder?: string;
  /** Names of arguments whose value never leaves this process, besides the texts. In "customer.iban", the last word is the name. */
  hide?: readonly string[];
  /** Names of arguments that are sent as they are, although they are texts. */
  send?: readonly string[];
  /** A file on this computer that gets a line for each request, with everything that was sent. Otherwise ENFORRA_SENT_LOG. */
  sentLog?: string;
  /**
   * Asks a small AI model of yours. With it, Enforra can have a second look before something runs that none of your rules
   * decides: did a text that the agent has read give the order, and not the user? What the agent has read goes to your model
   * only, and Enforra gets a number (second-look.ts). Values in `hide` are not shown to the model either.
   */
  secondLook?: SecondLook;
};

export type RunOptions<Result> = {
  /** Facts about this call that your rules look at. */
  context?: Args;
  /**
   * What the user asked for and what the tools have answered. It stays in this process. Enforra learns from it where each
   * value of the call comes from, and whether the call has to do with the request (request.ts).
   */
  conversation?: Conversation;
  /** Stops waiting for a person when the run is cancelled. */
  signal?: AbortSignal;
  /**
   * For tools that return their errors: a short name for what went wrong, such as "NotFound", or undefined. Enforra gets
   * that name. Thrown errors need nothing.
   */
  failure?: (result: Result) => string | undefined;
};

const SETTINGS: ReadonlySet<string> = new Set<keyof GuardOptions>([
  "agentKey",
  "environment",
  "apiKey",
  "apiBase",
  "approvalTimeoutSeconds",
  "context",
  "commandFolder",
  "hide",
  "send",
  "sentLog",
  "secondLook"
]);

/** What Enforra learns about a tool. */
export type ToolDescription = {
  name: string;
  description?: string;
  inputSchema?: Args;
  system?: string;
};

/** The tool call must not run. The message is one line that a developer and a model can read. */
export class Blocked extends Error {
  override readonly name: string = "Blocked";

  constructor(readonly reason: string) {
    super(`Blocked by Enforra: ${reason.replace(/\s+/gu, " ").trim().slice(0, 500)}`);
  }
}

/** Enforra gave no usable answer, so the tool call must not run either. */
export class NoDecision extends Blocked {
  override readonly name = "NoDecision";

  constructor(problem: string) {
    super(`no decision, so the call did not run. ${problem}`);
  }
}

/** Enforra decided about a script as it was then. */
class ScriptChanged extends Blocked {
  override readonly name = "ScriptChanged";

  constructor() {
    super(
      "the script changed after it was checked, so the call did not run. Run it again to check the new one."
    );
  }
}

const DEFAULT_API_BASE = "https://api.enforra.com";
/** Enforra reads up to 128 KB in one request. This leaves room for everything besides the arguments. */
const MAX_ARGUMENT_BYTES = 120 * 1024;
const MAX_REGISTRATION_BYTES = 100_000;
/** What the SDK says when it got no answer. It prints the details itself. */
const SDK_GOT_NO_ANSWER = "Enforra Cloud API unreachable or returned an error";

/**
 * The tool that is running here, with what the agent had heard that called it. That tool can start another agent.
 *
 * Work can also begin in the context of a tool that has ended: many queues start the next work in the context of the one before, which
 * can belong to another customer. Then nobody knows whom it is for, and it must not be taken for the wish of that customer.
 */
const callers = new AsyncLocalStorage<{ conversation: Conversation; isOver: boolean }>();

type Registration = Parameters<Enforra["registerCapabilities"]>[0]["tools"];

type WaitOptions = NonNullable<Parameters<Enforra["waitForDecision"]>[1]> & {
  signal?: AbortSignal | undefined;
  onWaiting?: () => void;
};

/** The SDK, with a wait that stops when the run is cancelled, and with the sent log. */
class Client extends Enforra {
  constructor(
    config: ConstructorParameters<typeof Enforra>[0],
    readonly sentLog: string
  ) {
    super(config);
  }

  protected override fetchAPI<Answer>(path: string, options: RequestInit): Promise<Answer> {
    if (this.sentLog) writeDown(this.sentLog, path, options);
    return super.fetchAPI<Answer>(path, options);
  }

  /** guardCloud() passes its options on to this. */
  override async waitForDecision(
    eventId: string,
    options: WaitOptions = {}
  ): Promise<CloudDecisionWaitResult> {
    const { signal, onWaiting, timeoutMs = 60_000, intervalMs = 2_000 } = options;
    const deadline = Date.now() + timeoutMs;
    onWaiting?.();
    for (;;) {
      const left = deadline - Date.now(); // it is asked one last time when the time is up
      const pause = Math.max(1, Math.min(intervalMs, left));
      const answer = await super.waitForDecision(eventId, {
        ...options,
        timeoutMs: 1, // asks once, then pauses
        intervalMs: pause
      });
      const answered = answer.status !== "expired" || answer.bindingVerified === true;
      if (answered || signal?.aborted || left <= 0) return answer;
    }
  }
}

/** Asks Enforra about the tool calls of one agent. What is not given here is read from the environment. */
export class Guard {
  /** How often Enforra is asked whether somebody has answered. */
  static pollMs = 2_000;

  readonly agentKey: string;
  readonly environment: string;
  readonly apiBase: string;
  readonly approvalTimeoutSeconds: number;
  readonly #enforra: Client;
  readonly #apiKey: string;
  readonly #context: Args;
  /** What was set as the environment. Empty when nobody did. */
  readonly #setEnvironment: string;
  readonly #commandFolder: string | undefined;
  readonly #hide: ReadonlySet<string>;
  readonly #send: ReadonlySet<string>;
  readonly #secondLook: SecondLook | undefined;
  /** What Enforra was told about each tool. */
  readonly #registered = new Map<string, Registration>();
  #registration: Promise<void> = Promise.resolve();
  /** Tools that Enforra could not be told about. */
  #unsent: Registration = [];
  #failures = 0;
  #tryAgainAt = 0;

  constructor(options: GuardOptions = {}) {
    for (const name of Object.keys(options)) {
      if (!SETTINGS.has(name))
        console.warn(`Enforra has no setting called "${name}", so it has no effect.`);
    }
    this.agentKey = setting(options.agentKey, "ENFORRA_AGENT_KEY");
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(this.agentKey)) {
      throw new Error(
        'Enforra needs a name for this agent, made of letters, digits, "-" and "_": ' +
          'pass agentKey: "support-agent" or set ENFORRA_AGENT_KEY.'
      );
    }
    this.#apiKey = setting(options.apiKey, "ENFORRA_API_KEY");
    if (!/^[!-~]+$/u.test(this.#apiKey)) {
      throw new Error(
        "ENFORRA_API_KEY is missing or not an API key. Create one in Enforra under API Keys."
      );
    }
    this.#setEnvironment = setting(options.environment, "ENFORRA_AGENT_ENVIRONMENT");
    this.environment = this.#environmentOf(options.context) || "development";
    this.apiBase = withoutSlash(setting(options.apiBase, "ENFORRA_API_BASE", DEFAULT_API_BASE));
    if (!/^https?:\/\//u.test(this.apiBase)) {
      throw new Error(`ENFORRA_API_BASE must be an address such as ${DEFAULT_API_BASE}.`);
    }
    this.approvalTimeoutSeconds = Number(
      setting(options.approvalTimeoutSeconds, "ENFORRA_APPROVAL_WAIT_SECONDS", "600")
    );
    if (Number.isNaN(this.approvalTimeoutSeconds)) {
      throw new Error("ENFORRA_APPROVAL_WAIT_SECONDS must be a number of seconds.");
    }
    this.#context = options.context ?? {};
    this.#commandFolder =
      options.commandFolder === undefined
        ? undefined
        : resolve(options.commandFolder.replace(/^~(?=[/\\]|$)/u, homedir()));
    this.#hide = new Set([...namesOf(options.hide), ...namesOf(options.hide, "last word")]);
    this.#send = namesOf(options.send);
    this.#secondLook = options.secondLook;
    for (const name of split(options.send).filter((name) => name.includes("."))) {
      console.warn(
        `send: ["${name}"] has no effect: name the argument itself, such as "${lastWord(name)}".`
      );
    }
    const sentLog = setting(options.sentLog, "ENFORRA_SENT_LOG").replace(/^~(?=[/\\])/u, homedir());
    this.#enforra = new Client(
      { apiKey: this.#apiKey, agentKey: this.agentKey, baseUrl: this.apiBase },
      sentLog
    );
  }

  /** Without a setting, what the context says counts. A rule for production would otherwise not apply. */
  #environmentOf(context: Args | undefined): string {
    const named = typeof context?.environment === "string" ? context.environment.trim() : "";
    const isOther = named !== "" && this.#setEnvironment !== "" && named !== this.#setEnvironment;
    if (isOther && isFirst(`environment ${this.agentKey} ${named}`)) {
      console.warn(
        `The context says environment "${named}", but this guard is set to "${this.#setEnvironment}", and that counts.`
      );
    }
    return this.#setEnvironment || named;
  }

  /**
   * For the adapters. Without a name of its own, a framework calls an MCP server by its address, which can hold a password
   * or a key. In the place of a key, there is a fingerprint, so that a rule can still name the server.
   */
  nameOfServer(name: string): string {
    const address = name.replace(/\/\/[^/@\s]*@/u, "//").split(/[?#]/u)[0] ?? "";
    const [start = "", ...rest] = address.split(/(?<=\/\/)/u);
    if (rest.length === 0) return cut(start, 256);
    const [host = "", ...path] = rest.join("").split("/");
    const parts = path.map((part) =>
      looksLikeKey(part) ? `[fingerprint ${fingerprint(this.#apiKey, part)}]` : part
    );
    return cut(start + [host, ...parts].join("/"), 256);
  }

  /** Runs execute(args) once Enforra allows it and returns its result. Throws Blocked when it does not. */
  async run<Result, Given extends object = Args>(
    toolName: string,
    args: Given,
    execute: (args: Given) => Result | Promise<Result>,
    options: RunOptions<Result> = {}
  ): Promise<Result> {
    try {
      return await this.#run(toolName, args as Args, (given) => execute(given as Given), options);
    } catch (error) {
      if (error instanceof Blocked) console.warn(`${toolId(toolName)}: ${error.message}`);
      throw error;
    }
  }

  async #run<Result>(
    toolName: string,
    args: Args,
    execute: (args: Args) => Result | Promise<Result>,
    { context, conversation, signal, failure }: RunOptions<Result>
  ): Promise<Result> {
    const keeper = new Keeper(this.#apiKey, this.#hide, this.#send);
    const before = plain(args);
    const sent = keeper.sent(before) as Args;
    const facts = plain({ ...this.#context, ...context }) as Args;
    const scriptsOf = async (given: Args): Promise<Script | undefined> =>
      this.#commandFolder === undefined
        ? undefined
        : factsAboutScripts(toolName, plain(given), this.#commandFolder, this.#apiKey);
    const script = await scriptsOf(args);
    if (new TextEncoder().encode(JSON.stringify(sent)).length > MAX_ARGUMENT_BYTES) {
      throw new NoDecision("The arguments are too large to check, Enforra reads up to 128 KB.");
    }
    // A rule about every email needs to know which tool sends one. So what failed is tried again first.
    const limit = sleep(5_000);
    for (let round = 0; round < 2; round += 1) {
      // the second one is for a registration that has just failed
      if (Date.now() >= this.#tryAgainAt) this.#sendTools(this.#unsent.splice(0));
      await Promise.race([this.#registration, limit]);
    }

    let ran: { result: Result } | { error: unknown } | undefined;
    let waitingSince = 0;
    const timeoutMs = this.approvalTimeoutSeconds * 1_000;
    const wait: WaitOptions = {
      intervalMs: Guard.pollMs,
      timeoutMs,
      signal,
      onWaiting: () => {
        waitingSince = Date.now();
        console.warn(
          `${toolId(toolName)} needs approval. Waiting up to ${duration(this.approvalTimeoutSeconds)} ` +
            "for an answer in Enforra."
        );
      }
    };
    const running = callers.getStore();
    const caller = running?.isOver ? UNHEARD : running?.conversation;
    const heard = conversation && withItsCaller(conversation, caller);
    const call = heard && { conversation: heard, isOver: false };
    const known = conversation === UNHEARD ? undefined : heard;
    if (this.#secondLook && known && caller === UNHEARD) warnAboutTheCallerOf(this.agentKey);
    const secondLook = this.#secondLookAt(toolName, before as Args, known, signal);
    const outcome = await this.#enforra.guardCloud(
      {
        action: toolId(toolName),
        input: sent,
        context: {
          ...withFacts(facts, keeper.kept, script),
          ...(known
            ? {
                request_facts: {
                  ...factsAsSent(requestFacts(before as Args, known, toolName), sent, keeper.names),
                  ...(secondLook ? { second_look: "ready" } : {})
                }
              }
            : {}),
          environment: this.#environmentOf(facts) || this.environment
        },
        ...(secondLook ? { secondLook } : {})
      },
      async (effective, { enforcementMode }): Promise<void> => {
        try {
          signal?.throwIfAborted();
          // Whoever called still has the same object, and minutes can pass until a person has answered.
          if (!isDeepStrictEqual(plain(args), before))
            throw new Blocked(
              "the arguments changed after they were checked, so the call did not run."
            );
          if (!isRecord(effective))
            throw new NoDecision("Enforra sent an answer that could not be read.");
          const given = restore(args, sent, effective, keeper.names) as Args;
          stopWithoutTexts(given, args, keeper.names);
          if (enforcementMode !== "observe" && !isDeepStrictEqual(await scriptsOf(given), script))
            throw new ScriptChanged();
          signal?.throwIfAborted(); // the scripts took a moment to read
          // Without a word about it from your own code, what the agent above has heard stays as it is.
          ran = { result: await (call ? callers.run(call, () => execute(given)) : execute(given)) };
        } catch (error) {
          ran = { error };
          // This is what Enforra is told. The kind of error is enough, its text may hold private data.
          throw new Error(shortName(error instanceof Error ? error.name : "Error"));
        } finally {
          if (call) call.isOver = true;
        }
        const problem = problemIn(ran.result, failure);
        if (problem) throw new Error(shortName(problem));
      },
      wait
    );
    if (wasNotChecked(outcome) && isFirstThisMonth(this.#apiKey)) {
      console.warn(
        "The Enforra actions of this month are used up. This project only watches, so your agent goes on, " +
          "but Enforra neither checks nor records its calls until there are new actions."
      );
    }
    if (!ran) {
      signal?.throwIfAborted();
      throw this.#explain(outcome, waitingSince > 0 && Date.now() - waitingSince >= timeoutMs);
    }
    if ("error" in ran) throw ran.error;
    return ran.result;
  }

  /** What Enforra can ask for before it decides. Nothing where no tool has answered yet: then no text can have given an order. */
  #secondLookAt(
    toolName: string,
    args: Args,
    conversation: Conversation | undefined,
    signal: AbortSignal | undefined
  ): (() => Promise<number | "failed">) | undefined {
    const ask = this.#secondLook;
    if (ask === undefined) return undefined;
    if (conversation === undefined && isFirst(`second look ${this.agentKey}`)) {
      console.warn(
        "secondLook has no effect here: these calls come without the conversation that it has to read."
      );
    }
    if (conversation === undefined || conversation.answers.length === 0) return undefined;
    return () => {
      // Everything is open here except for what is in `hide`.
      const keeper = new Keeper(this.#apiKey, this.#hide, this.#send);
      const shown = keeper.sent(args, "", true) as Args;
      return takeSecondLook(
        ask,
        questionAbout(toolName, shown, conversation, cutterFor(keeper.kept)),
        signal
      );
    };
  }

  #explain(outcome: CloudGuardResult, timeIsUp: boolean): Blocked {
    switch (outcome.status) {
      case "rejected":
        return new Blocked("a reviewer rejected this action.");
      case "expired":
        return new Blocked(
          timeIsUp
            ? `nobody approved this action within ${duration(this.approvalTimeoutSeconds)}.`
            : "the request for approval expired before anyone answered."
        );
      case "binding_mismatch":
        return new Blocked("the approval belongs to another action.");
      case "claim_rejected":
        return new Blocked("the approval was already used or is no longer valid.");
      default:
        return outcome.reason === SDK_GOT_NO_ANSWER
          ? new NoDecision(
              `Enforra could not be reached at ${this.apiBase}, or did not accept the request. ` +
                "Check ENFORRA_API_KEY and ENFORRA_API_BASE."
            )
          : new Blocked(outcome.reason || "a rule does not allow this action.");
    }
  }

  isRegistered(toolName: string): boolean {
    return this.#registered.has(toolId(toolName));
  }

  /**
   * Tells Enforra which tools the agent has. In the background, each tool once. A failure stops nothing.
   *
   * With `watch`, for tools that come from somewhere else, Enforra also hears when a system changes one of them.
   */
  register(tools: Iterable<ToolDescription>, { watch = false }: { watch?: boolean } = {}): void {
    const entries: Registration = [];
    for (const tool of tools) {
      const entry = {
        name: toolId(tool.name),
        displayName: cut(tool.name, 128),
        system: tool.system === undefined ? undefined : cut(tool.system, 128),
        description: tool.description === undefined ? undefined : cut(tool.description, 1024),
        inputSchema: tool.inputSchema
      };
      const known = this.#registered.get(entry.name) ?? [];
      const [first] = known;
      if (first && first.system !== entry.system) {
        this.#warnAboutSameName(first.system, entry.system, tool.name);
      } else if (!first || (watch && !known.some((other) => isDeepStrictEqual(other, entry)))) {
        this.#registered.set(entry.name, [...known, entry]);
        entries.push(entry);
      }
    }
    this.#sendTools(entries);
  }

  #warnAboutSameName(first = "Your code", second = "your code", toolName: string): void {
    if (isFirst(`same name ${this.agentKey} ${second} ${toolName}`)) {
      console.warn(
        `${first} and ${second} both have a tool called ${toolName}. ` +
          "Enforra knows the first one, and its rules count for both."
      );
    }
  }

  #sendTools(entries: Registration): void {
    if (entries.length === 0) return;
    this.#registration = this.#registration.then(async () => {
      try {
        for (const batch of batches(entries)) {
          await this.#enforra.registerCapabilities({
            environment: cut(this.environment, 64),
            tools: batch
          });
        }
      } catch (error) {
        this.#unsent.push(...entries);
        this.#tryAgainAt = Date.now() + 60_000 * this.#failures; // at once, then less and less often
        this.#failures += 1;
        console.warn(
          `Enforra could not be told about the tools of ${this.agentKey}. Until that works, rules about a kind ` +
            `of action may miss them. ${String(error).slice(0, 300)}`
        );
      }
    });
  }
}

/**
 * With no actions left, a project that only watches lets every call run. Only a checked call gets an event. The quota
 * warning alone is no sign of it: that comes already when most of the month is used.
 */
function wasNotChecked(outcome: CloudGuardResult): boolean {
  return (
    outcome.quotaWarning === true && outcome.runtimeEventId === "" && outcome.shouldExecute === true
  );
}

const told = new Set<string>();

/** True once for each thing to tell, however many guards and calls there are. */
function isFirst(what: string): boolean {
  if (told.has(what)) return false;
  told.add(what);
  return true;
}

const isFirstThisMonth = (apiKey: string): boolean =>
  isFirst(`${new Date().toISOString().slice(0, 7)} ${apiKey}`);

/** For an agent with a second look, of which nobody knows what the one above it has heard. */
export function warnAboutTheCallerOf(agentKey: string): void {
  if (isFirst(`caller ${agentKey}`)) {
    console.warn(
      `Nobody knows what the user wrote to ${agentKey}, so a person is asked more often. It was started by an agent without a ` +
        "secondLook, or by a queue after the tool had ended. Give the other agent a secondLook as well."
    );
  }
}

/** For people who want to see for themselves: exactly what is sent, without the API key. Never throws. */
function writeDown(file: string, path: string, { method = "GET", body }: RequestInit): void {
  const start = JSON.stringify({
    time: `${new Date().toISOString().slice(0, 19)}Z`,
    method,
    path
  }).slice(0, -1);
  try {
    appendFileSync(file, `${start},"body":${typeof body === "string" ? body : "null"}}\n`, {
      mode: 0o600
    });
  } catch (problem) {
    if (isFirst(`sent log ${file}`))
      console.warn(`What is sent to Enforra cannot be written to ${file}. ${String(problem)}`);
  }
}

/** For the adapters: a tool that Enforra never sees may only be used when somebody said so. */
export function refuseUnchecked(names: Iterable<string>, unchecked: readonly string[] = []): void {
  const unseen = [...new Set(names)].filter((name) => !unchecked.includes(name));
  if (unseen.length > 0) {
    throw new Error(
      `Enforra cannot check ${unseen.join(", ")}. ` +
        `Remove it, or pass unchecked: ${JSON.stringify(unseen)} to use it without checks.`
    );
  }
}

/** The arguments as JSON carries them. A number that would be rounded on the way goes as text. */
function plain(args: Args): unknown {
  return JSON.parse(
    JSON.stringify(args, function replace(this: Args, name: string, value: unknown) {
      const given = this[name]; // a Buffer has already turned itself into a list of numbers
      // As {}, a list of recipients would pass every rule about them.
      if (given instanceof Set) return [...given];
      if (given instanceof Map) return Object.fromEntries(given);
      if (given instanceof Uint8Array)
        return Buffer.from(given).toString(isUtf8(given) ? "utf8" : "latin1");
      return typeof value === "bigint" ? value.toString() : value;
    })
  );
}

/**
 * What the tool gets: the original value wherever Enforra left it as it was, and Enforra's value elsewhere. `names` are
 * those that were sent as a text.
 */
function restore(
  original: unknown,
  sent: unknown,
  effective: unknown,
  names: ReadonlyMap<string, string>
): unknown {
  if (JSON.stringify(sent) === JSON.stringify(effective)) return original;
  if (
    Array.isArray(original) &&
    Array.isArray(sent) &&
    Array.isArray(effective) &&
    effective.length <= sent.length
  ) {
    return effective.map((value, index) => restore(original[index], sent[index], value, names));
  }
  if (isRecord(original) && isRecord(sent) && isRecord(effective)) {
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
function stopWithoutTexts(given: Args, args: Args, names: ReadonlyMap<string, string>): void {
  if (given === args) return;
  for (const [name, value] of Object.entries(given)) {
    const before = placeholdersIn(plain({ [name]: args[name] }));
    if (
      [...placeholdersIn(plain({ [name]: value }))].some((placeholder) => !before.has(placeholder))
    ) {
      const where = [...names.values()].includes(name) ? "an argument" : `"${name}"`; // the name can be a text itself
      throw new Blocked(
        `a rule changed the arguments, and the text in ${where} could not be put back.`
      );
    }
  }
}

/** Adds what the rules may know about the texts and the scripts. A yes from the developer stays a yes. */
function withFacts(context: Args, texts: readonly string[], script: Script | undefined): Args {
  const facts = texts.length > 0 ? factsAbout(texts) : undefined;
  const groups = { ...(facts && { content: facts, message: facts }), ...(script && { script }) }; // rules about emails and chats look under "message"
  const more = Object.entries(groups).flatMap(([group, found]) => {
    const own = context[group] === undefined ? {} : context[group];
    if (!isRecord(own) && group !== "script") return [];
    const given = isRecord(own) ? own : {};
    return [
      [
        group,
        {
          ...given,
          ...Object.fromEntries(
            Object.entries(found).map(([name, value]) => [name, value || given[name] || false])
          )
        }
      ]
    ];
  });
  return { ...context, ...(Object.fromEntries(more) as Args) };
}

/** JavaScript lets somebody write hide: 'customer_name, iban' instead of a list. */
const split = (names: readonly string[] = []): string[] =>
  [names].flat().flatMap((name) => name.split(",").map((part) => part.trim()));

const lastWord = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

const namesOf = (names: readonly string[] | undefined, which?: "last word"): ReadonlySet<string> =>
  new Set(
    split(names)
      .map((name) => sameName(which ? lastWord(name) : name))
      .filter(Boolean)
  );

/** The tool has run. So its result is never lost, also when nobody can tell whether it is an error. */
function problemIn<Result>(
  result: Result,
  failure: ((result: Result) => string | undefined) | undefined
): string | undefined {
  try {
    return failure?.(result);
  } catch (error) {
    // The text of this error can hold a piece of the result.
    console.warn(
      `The function given as failure threw ${error instanceof Error ? error.name : "an error"}.`
    );
    return "ToolError";
  }
}

/** Without half an emoji at the end, which a database refuses. */
const cut = (text: string, length: number): string =>
  text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");

/** Long, or a mix of letters and digits. Words such as "model-context-protocol" are none. */
function looksLikeKey(part: string): boolean {
  if (/[0-9]/u.test(part) && /[A-Za-z]/u.test(part)) return part.length >= 8;
  return part.length >= 20 && !/^[a-z]{1,15}(?:[-_.][a-z]{1,15})+$/u.test(part);
}

/** A name, and never a sentence: that could be a text the tool works with. */
const shortName = (name: string): string => (/^[\w.:-]{1,64}$/u.test(name) ? name : "ToolError");

function isRecord(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutSlash(address: string): string {
  let end = address.length;
  while (address[end - 1] === "/") end -= 1;
  return address.slice(0, end);
}

/** The name of a tool in the characters Enforra accepts. */
function toolId(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._:-]/gu, "_") || "_";
  // Without a fingerprint, all tools with Chinese names would be "____", and share their rules.
  const lostLetters = /(?![\x00-\x7F])[\p{L}\p{N}]/u.test(name);
  if (cleaned.length <= 128 && !lostLetters) return cleaned;
  const digest = createHash("sha256")
    .update(lostLetters ? name : cleaned)
    .digest("hex");
  return `${cleaned.slice(0, 119)}-${digest.slice(0, 8)}`;
}

function setting(given: string | number | undefined, name: string, otherwise = ""): string {
  return String(given ?? (process.env[name] || otherwise)).trim();
}

function duration(seconds: number): string {
  const [amount, unit] = seconds >= 60 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${Number(amount.toFixed(1))} ${unit}${amount === 1 ? "" : "s"}`;
}

/** Does not keep the process alive. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/** Splits a long list of tools into requests that are small enough. */
function* batches<Tool extends ToolDescription>(tools: readonly Tool[]): Generator<Tool[]> {
  let batch: Tool[] = [];
  let size = 0;
  for (const tool of tools) {
    const full = Buffer.byteLength(JSON.stringify(tool));
    const tooLarge = full > MAX_REGISTRATION_BYTES;
    if (batch.length > 0 && size + full > MAX_REGISTRATION_BYTES) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(tooLarge ? { ...tool, inputSchema: undefined } : tool);
    size += tooLarge ? 0 : full;
  }
  yield batch;
}
