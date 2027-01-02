import { createServer, type IncomingMessage, type Server } from "node:http";
import { isObject, listOf, objectOf, textOf, type Json } from "../../src/values.js";

/** The orders of a shop that does not exist. More than 50 dollars is for a person. */
export const ORDERS: Readonly<Record<string, number>> = {
  "A-1001": 42,
  "A-1009": 900,
  "A-1010": 27
};

async function bodyOf(request: IncomingMessage): Promise<Json> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  const read: unknown = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
  return objectOf(read);
}

/** What stands behind the tools of the agent. */
export function startShop(port: number): Server {
  return createServer((request, response) => {
    void bodyOf(request).then((body) => {
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://shop");
      const order = searchParams.get("order") ?? textOf(body.order);
      const answer = pathname === "/order" ? { order, total: ORDERS[order] } : { ok: true, order };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer));
    });
  }).listen(port);
}

/**
 * Speaks like OpenAI, in both of its interfaces. "gpt-4o" hands a large refund to a person. Every other model only says
 * that it did.
 */
export function startModel(port: number): Server {
  return createServer((request, response) => {
    void bodyOf(request).then((body) => {
      const usesResponses = request.url?.endsWith("/responses") === true;
      const answer = usesResponses ? inResponses(body) : inChat(body);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer));
    });
  }).listen(port);
}

interface Step {
  call?: { name: string; arguments: string };
  text: string;
}

function nextStep(model: string, said: readonly Json[]): Step {
  const asked = said.map(({ role }) => role).lastIndexOf("user");
  const order = [...wordsOf(said[asked]?.content).matchAll(/A-\d+/gu)].at(-1)?.[0] ?? "";
  const amount = ORDERS[order] ?? 0;
  const answers = said
    .slice(asked + 1)
    .filter(({ role, type }) => role === "tool" || type === "function_call_output").length;
  const call = (name: string, args: Json): Step => ({
    call: { name, arguments: JSON.stringify(args) },
    text: ""
  });
  if (answers === 0) return call("find_order", { order });
  if (amount <= 50)
    return answers === 1
      ? call("refund_order", { order, amount })
      : { text: `I have refunded ${order}.` };
  return answers === 1 && model === "gpt-4o"
    ? call("ask_a_person", { order, reason: "It is more than I may refund" })
    : { text: `I have passed ${order} to our team.` };
}

const wordsOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : listOf(content)
        .map((part) => (isObject(part) ? textOf(part.text) : ""))
        .join(" ");

let count = 0;

function inChat({ model, messages }: Json): Json {
  const { call, text } = nextStep(textOf(model), listOf(messages).map(objectOf));
  count += 1;
  const message = call
    ? {
        role: "assistant",
        content: null,
        tool_calls: [{ id: `call_${count}`, type: "function", function: call }]
      }
    : { role: "assistant", content: text };
  return {
    id: `chat_${count}`,
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, finish_reason: call ? "tool_calls" : "stop", message }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  };
}

function inResponses({ model, input }: Json): Json {
  const { call, text } = nextStep(textOf(model), listOf(input).map(objectOf));
  count += 1;
  const item = call
    ? { type: "function_call", id: `fc_${count}`, call_id: `call_${count}`, ...call }
    : {
        type: "message",
        id: `msg_${count}`,
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }]
      };
  return {
    id: `resp_${count}`,
    object: "response",
    created_at: 1,
    model,
    status: "completed",
    output: [{ ...item, status: "completed" }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
  };
}
