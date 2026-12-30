/** A small stand-in for the Enforra API. Like the real one it accepts a claim once, and a result only after a claim. */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

export const ALLOW = { decision: "allow", reason: "Matched policy: Fine" };
export const BLOCK = { decision: "block", reason: "Matched policy: Not this one" };
/** What the real API answers, as it is, when the actions of the month are used up: while it watches, and under protection. */
export const USED_UP_WATCHING = {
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
export const USED_UP_PROTECTED = {
  raw: JSON.stringify({
    decision: "block",
    should_execute: false,
    reason:
      "Monthly governed action quota exceeded (10000/10000). Purchase additional actions or upgrade your plan to continue.",
    runtime_event_id: "",
    quota_warning: true
  })
};
/** Answers to the status requests, the last one stays: pending, approved, rejected, expired or error. */
export const approval = (polls, more) => ({
  decision: "require_approval",
  reason: "Matched policy: Ask first",
  polls,
  ...more
});

export class FakeEnforra {
  /** What the API answers, or a function that gets the request and returns it. */
  rule = ALLOW;
  requests = [];
  registerStatus = 200;
  registerDelayMs = 0;
  #events = new Map();

  constructor() {
    this.server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request.setEncoding("utf8")) text += chunk;
      const body = text ? JSON.parse(text) : {};
      this.requests.push({
        method: request.method,
        path: request.url,
        body,
        headers: request.headers
      });
      const [status, answer, headers] = await this.#answer(request.url, body);
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(typeof answer === "string" ? answer : JSON.stringify(answer));
    });
  }

  async start() {
    await new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }

  /** What was asked, in order, such as ['decide', 'status', 'claim', 'result']. Without the registration. */
  steps() {
    return this.requests
      .map(({ path }) => path.split("/").at(-1))
      .filter((step) => step !== "register");
  }

  bodies(step) {
    return this.requests.filter(({ path }) => path.endsWith(`/${step}`)).map(({ body }) => body);
  }

  async #answer(path, body) {
    if (path === "/v1/agent-capabilities/register") {
      await sleep(this.registerDelayMs, undefined, { ref: false }); // a long delay must not keep the tests alive
      return [this.registerStatus, { created: 1, detail: "No room for more agents" }];
    }
    if (path === "/v1/decide") return this.#decide(body);
    const [id, step] = path.replace("/v1/decide/", "").split("/");
    const event = this.#events.get(id);
    if (!event) return [404, { detail: "Runtime event not found." }];
    const { rule, digest } = event;
    if (step === "status") return this.#status(event);
    if (step === "claim") {
      if (
        rule.claimStatus ||
        event.state !== "approved" ||
        body.approval_binding_digest !== digest ||
        event.claimed
      ) {
        return [
          rule.claimStatus ?? 409,
          { detail: "Approval has already been claimed for execution." }
        ];
      }
      event.claimed = true;
      return [200, { claimed: rule.claimed ?? true }];
    }
    if (!event.claimed || body.approval_binding_digest !== digest)
      return [409, { detail: "Execution was not claimed." }];
    return [200, { status: body.status }];
  }

  async #decide(body) {
    const rule = typeof this.rule === "function" ? this.rule(body) : this.rule;
    await sleep(rule.delayMs ?? 0);
    if (rule.raw !== undefined) return [200, rule.raw];
    if (rule.http)
      return [
        rule.http,
        { detail: "Something went wrong" },
        rule.location && { location: rule.location }
      ];
    const id = randomUUID();
    const answer = {
      decision: rule.decision,
      should_execute:
        rule.decision === "allow" ||
        rule.decision === "log_only" ||
        rule.enforcement_mode === "observe",
      reason: rule.reason,
      enforcement_mode: rule.enforcement_mode ?? "enforce",
      runtime_event_id: id,
      effective_args: { ...body.args_summary, ...rule.change },
      constraints: rule.constraints,
      constraint_changes: rule.constraint_changes
    };
    if (rule.decision === "require_approval") {
      answer.approval_binding_digest = createHash("sha256")
        .update(id + JSON.stringify(body.args_summary))
        .digest("hex");
      this.#events.set(id, {
        rule,
        digest: answer.approval_binding_digest,
        polls: [...rule.polls],
        state: "pending"
      });
    }
    return [201, answer];
  }

  #status(event) {
    const state = event.polls.length > 1 ? event.polls.shift() : event.polls[0];
    if (state === "error") return [503, { detail: "Not now" }];
    event.state = state;
    return [
      200,
      {
        // The real API reports an expired request as rejected, and says so in approval_status.
        status: state === "expired" ? "rejected" : state === "pending" ? "pending_approval" : state,
        approval_status: state,
        approved: state === "approved",
        approval_binding_digest: event.rule.statusDigest ?? event.digest
      }
    ];
  }
}
