import type { ModelSettings, Talk } from "./n8n.js";
import { tokensIn, type Tokens } from "./tokens.js";
import type { Tool } from "./tools.js";
import { isObject, listOf, objectOf, textOf, type Json } from "./values.js";

export interface Call {
  id: string;
  tool: string;
  args: Json;
}

export interface Turn {
  calls: Call[];
  text: string;
  /** Why the model has stopped in the middle. Its calls may be cut off as well, so nobody should use them. */
  brokenOff?: string;
  /** Some services that speak like OpenAI do not say it. */
  tokens?: Tokens;
}

/** A setting of the agent that the new model does not take. In n8n, the agent would end with this error. */
export interface Refusal {
  setting: string;
  message: string;
}

export interface Connection {
  key: string;
  /** Where the model answers: OpenAI, something that speaks the same language, or Anthropic for a model of Claude. */
  baseUrl: string;
  fetch?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
}

export class ModelError extends Error {}

/** These models speak the Messages API of Anthropic. All others speak like OpenAI. */
export const isClaude = (model: string): boolean => model.startsWith("claude-");

const TRIES = 4;
/** So many settings no agent has. It ends a model that refuses whatever we send. */
const MOST_REFUSALS = 12;
const TIMEOUT_MS = 180_000;
const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/** One conversation with a model. It remembers what was said, so each step only adds the answers of the tools. */
export interface Conversation {
  next(answers: ReadonlyArray<{ id: string; answer: string }>): Promise<Turn>;
  refusals: readonly Refusal[];
}

export interface Opening {
  model: string;
  system: string;
  talk: readonly Talk[];
  tools: readonly Tool[];
  settings: ModelSettings;
  usesResponses: boolean;
}

export function startConversation(connection: Connection, opening: Opening): Conversation {
  const { model, system, talk, tools } = opening;
  const speaksClaude = isClaude(model);
  const usesResponses = opening.usesResponses && !speaksClaude;
  const refusals: Refusal[] = [];
  let settings = speaksClaude
    ? forClaude(opening.settings, model)
    : usesResponses
      ? forResponses(opening.settings)
      : forChat(opening.settings, model);
  const said: unknown[] = speaksClaude
    ? inClaude(talk)
    : usesResponses
      ? talk.flatMap(inResponses)
      : [...(system ? [{ role: "system", content: system }] : []), ...talk.map(inChat)];

  const body = (): Json =>
    speaksClaude
      ? {
          model,
          max_tokens: opening.settings.max_tokens ?? MOST_TOKENS_OF_CLAUDE,
          messages: said,
          ...(system && { system }),
          ...(tools.length > 0 && {
            tools: tools.map(({ name, description, parameters }) => ({
              name,
              description,
              input_schema: parameters
            }))
          }),
          ...settings
        }
      : usesResponses
        ? {
            model,
            input: said,
            ...(system && { instructions: system }),
            // Nothing stays with OpenAI, so its own notes travel along.
            store: false,
            include: ["reasoning.encrypted_content"],
            ...(tools.length > 0 && {
              tools: tools.map(({ name, description, parameters }) => ({
                type: "function",
                name,
                description,
                parameters,
                strict: false
              }))
            }),
            ...settings
          }
        : {
            model,
            messages: said,
            ...(tools.length > 0 && {
              tools: tools.map(({ name, description, parameters }) => ({
                type: "function",
                function: { name, description, parameters }
              }))
            }),
            ...settings
          };

  /** Refused while the model thinks first. Most newer models take a temperature when they do not. */
  let leftOut: Json = {};

  async function ask(): Promise<Json> {
    for (let refused = 0; refused <= MOST_REFUSALS; refused += 1) {
      const { status, answer } = await send(
        connection,
        speaksClaude ? "messages" : usesResponses ? "responses" : "chat/completions",
        body(),
        speaksClaude
          ? // A newer version takes a temperature from no model, and some older ones still have one in n8n.
            { "x-api-key": connection.key, "anthropic-version": "2023-06-01" }
          : { authorization: `Bearer ${connection.key}` }
      );
      if (status === 200) return answer;
      const error = objectOf(answer.error);
      const message = textOf(error.message) || `The model answered with status ${status}`;
      const setting = status === 400 ? settingIn(textOf(error.param), message, settings) : null;
      if (!setting) throw new ModelError(message);
      const before = settings;
      settings = without(settings, setting);
      const thought = before.reasoning_effort !== "none";
      if (thought && settings.reasoning_effort === "none") {
        // It does not think first any more, so what it has refused until now gets another try.
        settings = { ...settings, ...leftOut };
        const others = refusals.filter((one) => !(one.setting in leftOut));
        refusals.splice(0, refusals.length, ...others);
        leftOut = {};
      } else if (thought && !(renamed(setting) in settings)) {
        leftOut = { ...leftOut, [setting]: before[setting] };
      }
      refusals.push({ setting, message });
    }
    throw new ModelError("The model refuses every setting of this agent");
  }

  return {
    refusals,
    async next(answers) {
      if (speaksClaude) {
        if (answers.length > 0)
          said.push({ role: "user", content: answers.map((one) => resultOf(one.id, one.answer)) });
        return turnOfClaude(await ask(), said);
      }
      for (const { id, answer } of answers) {
        said.push(
          usesResponses
            ? { type: "function_call_output", call_id: id, output: answer }
            : { role: "tool", tool_call_id: id, content: answer }
        );
      }
      const answer = await ask();
      return usesResponses ? turnOfResponses(answer, said) : turnOfChat(answer, said);
    }
  };
}

function inChat({ role, content, calls = [], id }: Talk): Json {
  if (role === "tool") return { role, tool_call_id: id, content };
  if (calls.length === 0) return { role, content };
  return {
    role,
    content: content || null,
    tool_calls: calls.map(({ id: call, tool, args }) => ({
      id: call,
      type: "function",
      function: { name: tool, arguments: JSON.stringify(args) }
    }))
  };
}

function inResponses({ role, content, calls = [], id }: Talk): Json[] {
  if (role === "tool") return [{ type: "function_call_output", call_id: id, output: content }];
  return [
    ...(content || calls.length === 0 ? [{ role, content }] : []),
    ...calls.map(({ id: call, tool, args }) => ({
      type: "function_call",
      call_id: call,
      name: tool,
      arguments: JSON.stringify(args)
    }))
  ];
}

const resultOf = (id: string | undefined, content: string): Json => ({
  type: "tool_result",
  tool_use_id: id,
  content
});

/** The answers to calls that were made at once have to stand in one message. */
function inClaude(talk: readonly Talk[]): Json[] {
  const messages: Json[] = [];
  let results: Json[] = [];
  for (const { role, content, calls = [], id } of talk) {
    if (role === "tool") {
      if (results.length === 0) messages.push({ role: "user", content: results });
      results.push(resultOf(id, content));
      continue;
    }
    results = [];
    messages.push({
      role,
      content:
        calls.length === 0
          ? content
          : [
              ...(content ? [{ type: "text", text: content }] : []),
              ...calls.map(({ id: call, tool, args }) => ({
                type: "tool_use",
                id: call,
                name: tool,
                input: args
              }))
            ]
    });
  }
  return messages;
}

/** What the Anthropic Chat Model box of n8n sends when nobody has set a limit. Claude always needs one. */
const MOST_TOKENS_OF_CLAUDE = 4096;
/** Only these models take a temperature. For all newer ones, the box of n8n leaves it out, so the agent goes on. */
const TAKES_TEMPERATURE = /^claude-(?:2|instant|3|sonnet-4|haiku-4|opus-4(?:-[0-6])?(?:-\d{8})?$)/u;

/** The other settings do not exist in the Anthropic Chat Model box. */
function forClaude({ temperature, top_p }: ModelSettings, model: string): Json {
  if (!TAKES_TEMPERATURE.test(model)) return {};
  return {
    ...(temperature !== undefined && { temperature }),
    ...(top_p !== undefined && { top_p })
  };
}

/**
 * The limit of tokens has a new name for models that think first. The part of n8n that talks to OpenAI (LangChain 1.4)
 * uses it for these models only. For all others, a newer one too, it sends the old name, and the model may refuse it.
 */
const thinksFirst = (model: string): boolean => /^(?:o\d|gpt-5(?!-chat))/u.test(model);

function forChat({ json, max_tokens, ...settings }: ModelSettings, model: string): Json {
  return {
    ...settings,
    ...(max_tokens !== undefined && {
      [thinksFirst(model) ? "max_completion_tokens" : "max_tokens"]: max_tokens
    }),
    ...(json && { response_format: { type: "json_object" } })
  };
}

function forResponses({
  temperature,
  top_p,
  max_tokens,
  reasoning_effort,
  json
}: ModelSettings): Json {
  return {
    ...(temperature !== undefined && { temperature }),
    ...(top_p !== undefined && { top_p }),
    ...(max_tokens !== undefined && { max_output_tokens: max_tokens }),
    ...(reasoning_effort !== undefined && { reasoning: { effort: reasoning_effort } }),
    ...(json && { text: { format: { type: "json_object" } } })
  };
}

/** Which of our settings an error is about. `reasoning_effort` can be refused although nobody has set it. */
function settingIn(param: string, message: string, settings: Json): string | null {
  const named = param.split(".")[0] ?? "";
  if (named in settings) return named;
  const inMessage = Object.keys(settings).find((name) => message.includes(name));
  if (inMessage) return inMessage;
  const isAboutReasoning = param === "reasoning_effort" || /\breasoning_effort\b/u.test(message);
  return isAboutReasoning && settings.reasoning_effort !== "none" ? "reasoning_effort" : null;
}

const renamed = (setting: string): string =>
  setting === "max_tokens" ? "max_completion_tokens" : setting;

function without(settings: Json, setting: string): Json {
  const { [setting]: value, ...others } = settings;
  if (setting === "max_tokens") return { ...others, [renamed(setting)]: value };
  // Some models take tools in this interface only when they do not think first.
  if (setting === "reasoning_effort" && value !== "none")
    return { ...others, reasoning_effort: "none" };
  return others;
}

async function send(
  connection: Connection,
  path: string,
  body: Json,
  identity: Record<string, string>
): Promise<{ status: number; answer: Json }> {
  const { key, baseUrl, fetch: load = fetch, wait = sleep } = connection;
  const address = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const headers = { "content-type": "application/json", ...identity };
  const hide = (text: string): string => (key ? text.replaceAll(key, "[your key]") : text);
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      response = await load(address, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (error) {
      if (attempt < TRIES) {
        await wait(1000 * 2 ** attempt);
        continue;
      }
      throw new ModelError(
        hide(
          `No answer from ${new URL(baseUrl).host}: ${error instanceof Error ? error.message : "unknown error"}`
        )
      );
    }
    const text = await response.text();
    if ((response.status === 429 || response.status >= 500) && attempt < TRIES) {
      const asked = Number(response.headers.get("retry-after"));
      await wait(
        Number.isFinite(asked) && asked > 0 ? Math.min(asked, 60) * 1000 : 1000 * 2 ** attempt
      );
      continue;
    }
    try {
      const answer: unknown = JSON.parse(hide(text));
      return { status: response.status, answer: objectOf(answer) };
    } catch {
      throw new ModelError(
        hide(`The model answered with status ${response.status}, and with no JSON`)
      );
    }
  }
}

/** What the interfaces of OpenAI and Anthropic write when an answer is not complete. */
const BREAKS: Readonly<Record<string, string>> = {
  length: "the limit of tokens is reached",
  max_output_tokens: "the limit of tokens is reached",
  content_filter: "the content filter stops it",
  max_tokens: "the limit of tokens is reached",
  model_context_window_exceeded: "the conversation is too long for the model",
  refusal: "the model refuses to go on"
};

function turnOfChat(answer: Json, said: unknown[]): Turn {
  const choice = objectOf(listOf(answer.choices)[0]);
  if (!isObject(choice.message)) throw new ModelError("The model has sent no answer");
  const { message } = choice;
  const brokenOff = BREAKS[textOf(choice.finish_reason)];
  const tokens = tokensIn(answer.usage, "prompt_tokens", "completion_tokens");
  const toolCalls = listOf(message.tool_calls).map(objectOf);
  said.push({
    role: "assistant",
    content: message.content ?? null,
    ...(toolCalls.length > 0 && { tool_calls: toolCalls })
  });
  return {
    ...(brokenOff !== undefined && { brokenOff }),
    ...(tokens && { tokens }),
    text: textOf(message.content),
    calls: toolCalls.map((call) => {
      const { name, arguments: args } = objectOf(call.function);
      return { id: textOf(call.id), tool: textOf(name), args: readArguments(args) };
    })
  };
}

function turnOfResponses(answer: Json, said: unknown[]): Turn {
  const { status } = answer;
  if (status === "failed" || status === "cancelled" || !Array.isArray(answer.output))
    throw new ModelError(textOf(objectOf(answer.error).message) || "The model has sent no answer");
  const output = answer.output.map(objectOf);
  said.push(...output);
  const reason = textOf(objectOf(answer.incomplete_details).reason);
  const tokens = tokensIn(answer.usage, "input_tokens", "output_tokens");
  return {
    ...(status === "incomplete" && { brokenOff: BREAKS[reason] ?? "the model stops early" }),
    ...(tokens && { tokens }),
    text: output
      .filter((item) => item.type === "message")
      .flatMap((item) => listOf(item.content).map((part) => textOf(objectOf(part).text)))
      .join("\n"),
    calls: output
      .filter((item) => item.type === "function_call")
      .map((item) => ({
        id: textOf(item.call_id),
        tool: textOf(item.name),
        args: readArguments(item.arguments)
      }))
  };
}

const ENDS: readonly unknown[] = ["end_turn", "tool_use", "stop_sequence"];

function turnOfClaude(answer: Json, said: unknown[]): Turn {
  if (!Array.isArray(answer.content)) throw new ModelError("The model has sent no answer");
  // What it has thought is in there as well, and has to come back to it unchanged.
  said.push({ role: "assistant", content: answer.content });
  const parts = answer.content.map(objectOf);
  const { stop_reason: reason } = answer;
  const tokens = tokensIn(answer.usage, "input_tokens", "output_tokens");
  return {
    ...(!ENDS.includes(reason) && {
      brokenOff: BREAKS[textOf(reason)] ?? "the model stops early"
    }),
    ...(tokens && { tokens }),
    text: parts
      .filter(({ type }) => type === "text")
      .map(({ text }) => textOf(text))
      .join("\n"),
    calls: parts
      .filter(({ type }) => type === "tool_use")
      .map(({ id, name, input }) => ({
        id: textOf(id),
        tool: textOf(name),
        args: objectOf(input)
      }))
  };
}

function readArguments(args: unknown): Json {
  try {
    const read: unknown = JSON.parse(textOf(args) || "{}");
    return isObject(read) ? read : { input: read };
  } catch {
    return { "(not readable)": textOf(args) };
  }
}
