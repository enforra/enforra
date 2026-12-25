/**
 * Runs a tool call only when Enforra allows it.
 *
 * The steps around a call (decide, wait for a person, compare, claim, run, report) are those of the Enforra SDK. This
 * file adds what a plugin needs on top: settings from the environment, short messages, and values that stay private.
 */
import { createHash, createHmac } from "node:crypto";
import { Enforra, type CloudDecisionWaitResult, type CloudGuardResult } from "./sdk.js";

export type Args = Record<string, unknown>;

export type GuardOptions = {
  /** A fixed name for this agent, such as "support-agent". Otherwise ENFORRA_AGENT_KEY. */
  agentKey?: string;
  /** Otherwise ENFORRA_AGENT_ENVIRONMENT, or "development". */
  environment?: string;
  /** Otherwise ENFORRA_API_KEY. */
  apiKey?: string;
  /** Otherwise ENFORRA_API_BASE, or https://api.enforra.com. */
  apiBase?: string;
  /** How long a call waits for a person. Otherwise ENFORRA_APPROVAL_WAIT_SECONDS, or 600. */
  approvalTimeoutSeconds?: number;
  /** Facts about every call that your rules look at, such as { team: 'billing' }. */
  context?: Args;
  /** Names of arguments whose value never leaves this process. */
  hide?: readonly string[];
};

export type RunOptions<Result> = {
  /** Facts about this call that your rules look at. */
  context?: Args;
  /** Stops waiting for a person when the run is cancelled. */
  signal?: AbortSignal;
  /** For tools that return their errors: a short name for what went wrong, or undefined. Thrown errors need nothing. */
  failure?: (result: Result) => string | undefined;
};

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

const DEFAULT_API_BASE = "https://api.enforra.com";
/** Enforra reads up to 128 KB in one request. This leaves room for everything besides the arguments. */
const MAX_ARGUMENT_BYTES = 120 * 1024;
const MAX_REGISTRATION_BYTES = 100_000;
/** What the SDK says when it got no answer. It prints the details itself. */
const SDK_GOT_NO_ANSWER = "Enforra Cloud API unreachable or returned an error";

type Registration = Parameters<Enforra["registerCapabilities"]>[0]["tools"];

type WaitOptions = NonNullable<Parameters<Enforra["waitForDecision"]>[1]> & {
  signal?: AbortSignal | undefined;
  onWaiting?: () => void;
};

/** The SDK, with a wait that stops when the run is cancelled. guardCloud() passes its options on to it. */
class Client extends Enforra {
  override async waitForDecision(
    eventId: string,
    options: WaitOptions = {}
  ): Promise<CloudDecisionWaitResult> {
    const { signal, onWaiting, timeoutMs = 60_000 } = options;
    const deadline = Date.now() + timeoutMs;
    onWaiting?.();
    for (;;) {
      const answer = await super.waitForDecision(eventId, { ...options, timeoutMs: 1 }); // asks once, then pauses
      const answered = answer.status !== "expired" || answer.bindingVerified === true;
      if (answered || signal?.aborted || Date.now() >= deadline) return answer;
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
  readonly #hide: ReadonlySet<string>;
  readonly #registered = new Set<string>();
  #registration: Promise<void> = Promise.resolve();
  /** Tools that Enforra could not be told about. */
  #unsent: Registration = [];
  #failures = 0;
  #tryAgainAt = 0;

  constructor(options: GuardOptions = {}) {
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
    this.environment = setting(options.environment, "ENFORRA_AGENT_ENVIRONMENT", "development");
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
    this.#hide = new Set(options.hide);
    this.#enforra = new Client({
      apiKey: this.#apiKey,
      agentKey: this.agentKey,
      baseUrl: this.apiBase
    });
  }

  /** Runs execute(args) once Enforra allows it and returns its result. Throws Blocked when it does not. */
  async run<Result>(
    toolName: string,
    args: Args,
    execute: (args: Args) => Result | Promise<Result>,
    options: RunOptions<Result> = {}
  ): Promise<Result> {
    try {
      return await this.#run(toolName, args, execute, options);
    } catch (error) {
      if (error instanceof Blocked) console.warn(`${toolId(toolName)}: ${error.message}`);
      throw error;
    }
  }

  async #run<Result>(
    toolName: string,
    args: Args,
    execute: (args: Args) => Result | Promise<Result>,
    { context, signal, failure }: RunOptions<Result>
  ): Promise<Result> {
    const sent = this.#sent(args);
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
    const outcome = await this.#enforra.guardCloud(
      {
        action: toolId(toolName),
        input: sent,
        context: { ...this.#context, ...context, environment: this.environment }
      },
      async (effective): Promise<void> => {
        signal?.throwIfAborted();
        try {
          ran = { result: await execute(restore(args, sent, effective) as Args) };
        } catch (error) {
          ran = { error };
          // This is what Enforra is told. The kind of error is enough, its text may hold private data.
          throw new Error(error instanceof Error ? error.name : "Error");
        }
        const problem = failure?.(ran.result);
        if (problem) throw new Error(problem);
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

  /** Tells Enforra which tools the agent has. In the background, each tool once. A failure stops nothing. */
  register(tools: Iterable<ToolDescription>): void {
    const entries = [...tools]
      .filter((tool) => !this.isRegistered(tool.name))
      .map((tool) => ({
        name: toolId(tool.name),
        displayName: tool.name.slice(0, 128),
        system: tool.system?.slice(0, 128),
        description: tool.description?.slice(0, 1024),
        inputSchema: tool.inputSchema
      }));
    for (const { name } of entries) this.#registered.add(name);
    this.#sendTools(entries);
  }

  #sendTools(entries: Registration): void {
    if (entries.length === 0) return;
    this.#registration = this.#registration.then(async () => {
      try {
        for (const batch of batches(entries)) {
          await this.#enforra.registerCapabilities({
            environment: this.environment.slice(0, 64),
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

  /** The arguments as Enforra gets them: plain JSON, and a fingerprint in place of what is hidden. */
  #sent(args: Args): Args {
    const visible = Object.entries(args).map(
      ([name, value]) => [name, this.#hide.has(name) ? this.#fingerprint(value) : value] as const
    );
    return JSON.parse(
      JSON.stringify(Object.fromEntries(visible), (_, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value
      )
    ) as Args;
  }

  /** Lets a reviewer and Enforra tell two hidden values apart. Nobody can guess the value from it without the key. */
  #fingerprint(value: unknown): string {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    const digest = createHmac("sha256", this.#apiKey).update(text).digest("hex").slice(0, 16);
    return `[hidden: ${text.length} characters, fingerprint ${digest}]`;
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

/** True once a month for each API key, however many guards and calls there are. */
function isFirstThisMonth(apiKey: string): boolean {
  const month = `${new Date().toISOString().slice(0, 7)} ${apiKey}`;
  if (told.has(month)) return false;
  told.add(month);
  return true;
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

/** What the tool gets: the original value wherever Enforra left it as it was, and Enforra's value elsewhere. */
function restore(original: unknown, sent: unknown, effective: unknown): unknown {
  if (JSON.stringify(sent) === JSON.stringify(effective)) return original;
  if (
    Array.isArray(original) &&
    Array.isArray(sent) &&
    Array.isArray(effective) &&
    effective.length <= sent.length
  ) {
    return effective.map((value, index) => restore(original[index], sent[index], value));
  }
  if (isRecord(original) && isRecord(sent) && isRecord(effective)) {
    return Object.fromEntries(
      Object.entries(effective).map(([name, value]) => [
        name,
        name in sent ? restore(original[name], sent[name], value) : value
      ])
    );
  }
  return effective;
}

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
  if (cleaned.length <= 128) return cleaned;
  return `${cleaned.slice(0, 119)}-${createHash("sha256").update(cleaned).digest("hex").slice(0, 8)}`;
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
    const full = JSON.stringify(tool).length;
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
