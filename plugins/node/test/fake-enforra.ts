/** A small stand-in for the Enforra API. Like the real one it accepts a claim once, and a result only after a claim. */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export const API_KEY = "enf_cloud_test_0123456789abcdef";

type Json = Record<string, unknown>;

/** What the API answers for one tool. */
export type Rule = {
  decision: string;
  reason?: string;
  /** The arguments that come back, or a function that makes them from those that were sent. */
  effectiveArgs?: Json | ((sent: any) => Json); // eslint-disable-line @typescript-eslint/no-explicit-any -- each test knows
  /** Answers to the status requests, the last one stays: pending, approved, rejected, expired or error. */
  polls?: string[];
  statusDigest?: string;
  claimStatus?: number;
  claimDelayMs?: number;
  /** This answer to a claim, with status 200. */
  claimAnswer?: Json;
  resultStatus?: number;
  /** Fails with this status. */
  http?: number;
  location?: string;
  /** This body as it is. */
  raw?: string;
  enforcementMode?: "observe";
  delayMs?: number;
  /** Wants a second look where one is offered. This is the answer when that says 9 or more, or fails. */
  secondLook?: Rule;
};

export const ALLOW: Rule = { decision: "allow", reason: "Matched policy: Fine" };
export const BLOCK: Rule = { decision: "block", reason: "Matched policy: Not this one" };
/** What the real API answers, as it is, when the actions of the month are used up: while it watches, and under protection. */
export const USED_UP_WATCHING: Rule = {
  decision: "",
  raw: JSON.stringify({
    decision: "allow",
    should_execute: true,
    reason:
      "The actions of this month are used up, so Enforra did not check or record this one. " +
      "The project only watches, so nothing is stopped.",
    runtime_event_id: "",
    quota_warning: true,
    enforcement_mode: "observe"
  })
};
export const USED_UP_PROTECTED: Rule = {
  decision: "",
  raw: JSON.stringify({
    decision: "block",
    should_execute: false,
    reason:
      "Monthly governed action quota exceeded (10000/10000). Purchase additional actions or upgrade your plan to continue.",
    runtime_event_id: "",
    quota_warning: true
  })
};
export const approval = (polls: string[], more: Partial<Rule> = {}): Rule => ({
  decision: "require_approval",
  reason: "Matched policy: Ask first",
  polls,
  ...more
});

type Event = { rule: Rule; digest: string; polls: string[]; state: string; claimed: boolean };

export class FakeEnforra {
  rules: Record<string, Rule> = {};
  requests: { method: string; path: string; body: Json; headers: IncomingHttpHeaders }[] = [];
  registerDelayMs = 0;
  registerStatus = 200;
  url = "";
  readonly #events = new Map<string, Event>();
  readonly #server: Server;

  constructor() {
    this.#server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const body = (text ? JSON.parse(text) : {}) as Json;
      const path = request.url ?? "";
      this.requests.push({ method: request.method ?? "", path, body, headers: request.headers });
      const [status, answer, headers] = await this.#answer(path, body);
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(typeof answer === "string" ? answer : JSON.stringify(answer));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", resolve);
    });
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }

  /** What was asked, in order, such as ['decide', 'status', 'claim', 'result']. Without the registration. */
  steps(): string[] {
    return this.requests
      .map(({ path }) => path.split("/").at(-1) ?? "")
      .filter((step) => step !== "register");
  }

  bodies(step: string): Json[] {
    return this.requests.filter(({ path }) => path.endsWith(`/${step}`)).map(({ body }) => body);
  }

  registered(): Record<string, Json> {
    const tools = this.bodies("register").flatMap((body) => body.tools as Json[]);
    return Object.fromEntries(tools.map((tool) => [tool.name as string, tool]));
  }

  async #answer(
    path: string,
    body: Json
  ): Promise<[number, Json | string, Record<string, string>?]> {
    if (path === "/v1/agent-capabilities/register") {
      await sleep(this.registerDelayMs, undefined, { ref: false }); // a long delay must not keep the tests alive
      return [this.registerStatus, { created: 1, detail: "No room for more agents" }];
    }
    if (path === "/v1/decide") return this.#decide(body);
    const [id = "", step] = path.replace("/v1/decide/", "").split("/");
    const event = this.#events.get(id);
    if (!event) return [404, { detail: "Runtime event not found." }];
    const digest = body.approval_binding_digest;
    if (step === "status") return this.#status(id, event);
    if (step === "claim") {
      await pause(event.rule.claimDelayMs ?? 0);
      if (
        event.rule.claimStatus ||
        event.state !== "approved" ||
        digest !== event.digest ||
        event.claimed
      ) {
        return [
          event.rule.claimStatus ?? 409,
          { detail: "Approval has already been claimed for execution." }
        ];
      }
      event.claimed = true;
      return [
        200,
        event.rule.claimAnswer ?? {
          runtime_event_id: id,
          claimed: true,
          approval_binding_verified: true
        }
      ];
    }
    if (event.rule.resultStatus) return [event.rule.resultStatus, { detail: "Not now" }];
    if (!event.claimed || digest !== event.digest)
      return [409, { detail: "Execution was not claimed." }];
    return [200, { runtime_event_id: id, status: body.status, approval_binding_verified: true }];
  }

  async #decide(body: Json): Promise<[number, Json | string, Record<string, string>?]> {
    let rule = this.rules[body.tool_name as string] ?? ALLOW;
    await pause(rule.delayMs ?? 0);
    const look = (body.context as { request_facts?: { second_look?: unknown } } | undefined)
      ?.request_facts?.second_look;
    if (rule.secondLook && look === "ready") {
      return [
        201,
        {
          decision: "block",
          should_execute: false,
          reason: "Enforra wants the second look first.",
          runtime_event_id: "",
          second_look: "wanted",
          enforcement_mode: "enforce"
        }
      ];
    }
    if (rule.secondLook && (look === "failed" || Number(look) >= 9)) rule = rule.secondLook;
    if (rule.raw !== undefined) return [200, rule.raw];
    if (rule.http) {
      return [
        rule.http,
        { detail: "Something went wrong" },
        rule.location ? { location: rule.location } : {}
      ];
    }
    const id = randomUUID();
    const effective =
      typeof rule.effectiveArgs === "function"
        ? rule.effectiveArgs(body.args_summary)
        : rule.effectiveArgs;
    const answer: Json = {
      decision: rule.decision,
      should_execute:
        rule.decision === "allow" ||
        rule.decision === "log_only" ||
        rule.enforcementMode === "observe",
      reason: rule.reason,
      enforcement_mode: rule.enforcementMode ?? "enforce",
      runtime_event_id: id,
      ...(effective ? { effective_args: effective } : {})
    };
    if (rule.decision === "require_approval") {
      const digest = createHash("sha256")
        .update(id + JSON.stringify(body.args_summary))
        .digest("hex");
      Object.assign(answer, {
        approval_binding_digest: digest,
        effective_args: effective ?? body.args_summary
      });
      this.#events.set(id, {
        rule,
        digest,
        polls: [...(rule.polls ?? [])],
        state: "pending",
        claimed: false
      });
    }
    return [201, answer];
  }

  #status(id: string, event: Event): [number, Json] {
    const state = (event.polls.length > 1 ? event.polls.shift() : event.polls[0]) ?? "pending";
    if (state === "error") return [503, { detail: "Not now" }];
    event.state = state;
    // The real API reports an expired request as rejected, and says so in approval_status.
    const status =
      state === "expired" ? "rejected" : state === "pending" ? "pending_approval" : state;
    return [
      200,
      {
        runtime_event_id: id,
        decision: "require_approval",
        status,
        approval_status: state,
        approved: state === "approved",
        approval_binding_digest: event.rule.statusDigest ?? event.digest
      }
    ];
  }
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
