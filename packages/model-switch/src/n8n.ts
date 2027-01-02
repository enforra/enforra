import type { Call } from "./model.js";
import { sumOf, tokensIn, type Tokens } from "./tokens.js";
import { toolOf, type Node, type Tool } from "./tools.js";
import { isObject, listOf, objectOf, textOf, type Json } from "./values.js";

export interface Step {
  tool: string;
  args: Json;
  /** What the tool answered, as the model reads it. */
  answer: string;
}

/** Since version 3 of its box, the memory of an agent also holds its earlier tool calls and their answers. */
export interface Talk {
  role: "user" | "assistant" | "tool";
  content: string;
  calls?: Call[];
  /** The call that this answer of a tool belongs to. */
  id?: string;
}

/** One run of an agent that n8n has saved: what was asked, what the agent did, and what came back. */
export interface SavedRun {
  id: string;
  startedAt: string;
  workflow: string;
  agent: string;
  model: string;
  /** The box of the model uses the newer interface of OpenAI ("Use Responses API"). */
  usesResponses: boolean;
  settings: ModelSettings;
  system: string;
  talk: Talk[];
  tools: Tool[];
  steps: Step[];
  answer: string;
  /** Of all calls of the model together, if n8n has saved them for each one. */
  tokens?: Tokens;
}

export interface ModelSettings {
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  reasoning_effort?: string;
  /** Answers in the form of JSON. */
  json?: boolean;
}

export interface Skipped {
  id: string;
  why: string;
}

const isAgent = (node: Node): boolean => node.type.endsWith(".agent");
const LINKS = { model: "ai_languageModel", tool: "ai_tool", memory: "ai_memory" } as const;

/** Takes the answer of n8n to `GET /api/v1/executions?includeData=true`, a list of executions, or a single one. */
export function readRuns(source: unknown): { runs: SavedRun[]; skipped: Skipped[] } {
  const executions = Array.isArray(source)
    ? source
    : isObject(source) && Array.isArray(source.data)
      ? source.data
      : [source];
  const runs: SavedRun[] = [];
  const skipped: Skipped[] = [];
  for (const execution of executions) {
    if (!isObject(execution)) continue;
    const id = String(execution.id ?? "?");
    const runData = objectOf(objectOf(objectOf(execution.data).resultData).runData);
    const workflow = objectOf(execution.workflowData);
    const nodes = listOf(workflow.nodes).flatMap(nodeOf);
    if (Object.keys(runData).length === 0) {
      skipped.push({ id, why: "n8n has saved no data of this run" });
      continue;
    }
    for (const agent of nodes.filter(isAgent)) {
      listOf(runData[agent.name]).forEach((agentRun, index) => {
        const read = readAgentRun({
          id,
          execution,
          workflow,
          nodes,
          runData,
          agent,
          agentRun: objectOf(agentRun),
          index
        });
        if (typeof read === "string") skipped.push({ id, why: read });
        else runs.push(read);
      });
    }
  }
  return { runs, skipped };
}

function nodeOf(value: unknown): Node[] {
  const { name, type, typeVersion, parameters, disabled } = objectOf(value);
  if (typeof name !== "string" || typeof type !== "string" || disabled === true) return [];
  return [
    {
      name,
      type,
      typeVersion: typeof typeVersion === "number" ? typeVersion : 1,
      parameters: objectOf(parameters)
    }
  ];
}

interface AgentRun {
  id: string;
  execution: Json;
  workflow: Json;
  nodes: Node[];
  runData: Json;
  agent: Node;
  agentRun: Json;
  /** The agent runs for the first time, the second time, ... */
  index: number;
}

/** A text says why this run cannot be used. */
function readAgentRun({
  id,
  execution,
  workflow,
  nodes,
  runData,
  agent,
  agentRun,
  index
}: AgentRun): SavedRun | string {
  const connected = (kind: string): Node[] => {
    const links = objectOf(workflow.connections);
    return nodes.filter((node) =>
      listOf(objectOf(links[node.name])[kind]).some((output) =>
        listOf(output).some((link) => objectOf(link).node === agent.name)
      )
    );
  };
  const order = (run: Json): number => Number(run.executionIndex ?? run.startTime ?? 0);
  // In a loop an agent runs several times. Since version 3 of its box, a call says which of these runs it belongs to, and the
  // run itself is counted anew after each tool. Before that, a call does not say it, but n8n counts everything in order.
  const isNamed = agent.typeVersion >= 3;
  const begins = order(agentRun);
  const ends = Math.min(
    ...listOf(runData[agent.name])
      .map((run) => order(objectOf(run)))
      .filter((other) => other > begins),
    Infinity
  );
  const ofThisAgent = (node: Node): Json[] =>
    listOf(runData[node.name])
      .map(objectOf)
      .filter((run) => {
        const { previousNode, previousNodeRun } = objectOf(listOf(run.source)[0]);
        if (previousNode !== agent.name) return false;
        return isNamed
          ? (previousNodeRun ?? 0) === index
          : order(run) > begins && order(run) < ends;
      });
  const given = (run: Json, kind: string, part: "data" | "inputOverride"): Json =>
    objectOf(objectOf(listOf(listOf(objectOf(run[part])[kind])[0])[0]).json);

  if (listOf(listOf(objectOf(agentRun.data).main)[0]).length > 1)
    return "the agent worked on several items in one run";
  const models = connected(LINKS.model);
  const asked = models
    .flatMap((node) => ofThisAgent(node).map((run) => ({ node, run })))
    .sort((a, b) => order(a.run) - order(b.run));
  const first = asked[0];
  if (!first) return "no call of a language model is saved for the agent";

  const input = given(first.run, LINKS.model, "inputOverride");
  const spoken = listOf(input.messages).map(textOf).join("\n");
  if (!/^Human: /mu.test(spoken)) return "the saved text does not show what was asked";
  const memory = connected(LINKS.memory).flatMap(ofThisAgent);
  const remembered = memory
    .filter((run) => order(run) < order(first.run))
    .map((run) => given(run, LINKS.memory, "data").chatHistory)
    .filter((one) => Array.isArray(one))
    .at(-1);
  const source = objectOf(listOf(agentRun.source)[0]);
  const before = objectOf(
    listOf(runData[textOf(source.previousNode)])[Number(source.previousNodeRun ?? 0)]
  );
  const talked = readTalk(spoken, {
    history: remembered ? remembered.map(objectOf) : connected(LINKS.memory).length > 0 ? null : [],
    asked: [
      agent.parameters.text,
      ...memory.map((run) => objectOf(given(run, LINKS.memory, "inputOverride").input).input),
      ...textsIn(objectOf(before.data).main)
    ].map(textOf)
  });
  if (!talked) return "a message in it contains lines that look like messages of their own";
  const { system, talk } = talked;

  const toolNodes = connected(LINKS.tool);
  const tools = toolNodes.flatMap((node) => toolOf(node) ?? []);
  const unknown = toolNodes.find((node) => toolOf(node) === null && ofThisAgent(node).length > 0);
  if (unknown)
    return `"${unknown.name}" gets its tools from an MCP server, and the saved run does not name them`;
  const steps = tools
    .flatMap((tool) => {
      const node = toolNodes.find(({ name }) => name === tool.node);
      return node ? ofThisAgent(node).map((run) => ({ tool, run })) : [];
    })
    .sort((a, b) => order(a.run) - order(b.run))
    .map(({ tool, run }) => ({
      tool: tool.name,
      args: argsOf(given(run, LINKS.tool, "inputOverride"), tool),
      answer: answerOf(run)
    }));

  const options = objectOf(first.node.parameters.options);
  const tokens = sumOf(
    asked.map(({ run }) =>
      tokensIn(given(run, LINKS.model, "data").tokenUsage, "promptTokens", "completionTokens")
    )
  );
  return {
    id,
    startedAt: textOf(execution.startedAt),
    workflow: textOf(workflow.name),
    agent: agent.name,
    model: textOf(objectOf(input.options).model) || modelIn(first.node),
    usesResponses:
      first.node.type.endsWith(".lmChatOpenAi") &&
      first.node.typeVersion >= 1.3 &&
      first.node.parameters.responsesApiEnabled !== false,
    settings: settingsOf(options),
    system,
    talk,
    tools,
    steps,
    answer: textOf(
      objectOf(objectOf(listOf(listOf(objectOf(agentRun.data).main)[0])[0]).json).output
    ),
    ...(tokens && { tokens })
  };
}

function modelIn({ parameters }: Node): string {
  return typeof parameters.model === "string"
    ? parameters.model
    : textOf(objectOf(parameters.model).value);
}

function settingsOf(options: Json): ModelSettings {
  const number = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  // The box of Anthropic has its own name for the limit.
  const maxTokens = number(options.maxTokens ?? options.maxTokensToSample);
  const all = {
    temperature: number(options.temperature),
    top_p: number(options.topP),
    max_tokens: maxTokens !== undefined && maxTokens > 0 ? maxTokens : undefined, // n8n writes -1 for "no limit"
    frequency_penalty: number(options.frequencyPenalty),
    presence_penalty: number(options.presencePenalty),
    reasoning_effort: textOf(options.reasoningEffort) || undefined,
    json: options.responseFormat === "json_object" || undefined
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
}

export interface Known {
  /** What the memory of the agent held, as n8n has saved it. `null`: there is a memory, and nobody knows what it held. */
  history: readonly Json[] | null;
  /** Texts that may be the question, because they went into the agent. */
  asked: readonly string[];
}

/**
 * n8n saves what the model has read as one text: "System: ...", then "Human: ..." and "AI: ..." by turns. A customer can
 * write such a line as well, for example when a chat is pasted into an email. So the lines alone do not say who has
 * spoken. What n8n has saved elsewhere does. `null`: it stays open, and a guess would test another question.
 */
export function readTalk(
  text: string,
  { history, asked }: Known
): { system: string; talk: Talk[] } | null {
  const messages = (history ?? []).map(messageOf);
  const starts = [
    ...(text.startsWith("System: ") ? [] : [0]),
    ...[...text.matchAll(/\n(?=Human: |AI: |Tool: |System: )/gu)].map(({ index }) => index + 1)
  ];
  const places = starts.flatMap((start) => {
    const question = afterAll(text, start, messages);
    return question === null ? [] : [{ start, question }];
  });
  const known = new Set(asked.map((one) => one.trim()).filter(Boolean));
  const sure =
    places.length === 1 || history === null
      ? places
      : places.filter(({ question }) => known.has(question.trim()));
  const [only] = sure;
  if (!only || sure.length > 1) return null;
  return {
    system: text.slice("System: ".length, Math.max(only.start - 1, 0)),
    talk: [
      ...complete(messages.flatMap(({ talk }) => talk ?? [])),
      { role: "user", content: only.question }
    ]
  };
}

/** A memory has a limit, so it can begin in the middle: with an answer whose call is gone. No model takes that. */
function complete(talk: readonly Talk[]): Talk[] {
  const answered = new Set(talk.flatMap(({ role, id }) => (role === "tool" && id ? [id] : [])));
  const asked = new Set<string>();
  return talk.flatMap((one) => {
    if (one.role === "tool") return one.id !== undefined && asked.has(one.id) ? [one] : [];
    const { calls: all = [], ...words } = one;
    const calls = all.filter(({ id }) => answered.has(id));
    for (const { id } of calls) asked.add(id);
    if (calls.length > 0) return [{ ...words, calls }];
    return words.content === "" ? [] : [words];
  });
}

interface Message {
  label: string;
  content: string;
  talk?: Talk;
}

const KINDS: Readonly<Record<string, { label: string; role?: Talk["role"] }>> = {
  HumanMessage: { label: "Human", role: "user" },
  AIMessage: { label: "AI", role: "assistant" },
  SystemMessage: { label: "System" },
  ToolMessage: { label: "Tool", role: "tool" }
};

/** A message in the memory, as LangChain writes it: what it is stands at the end of `id`, and what it says in `kwargs`. */
function messageOf(saved: Json): Message {
  const { name, content: words, tool_calls, tool_call_id } = objectOf(saved.kwargs);
  const content =
    typeof words === "string"
      ? words
      : listOf(words)
          .map((part) => textOf(objectOf(part).text))
          .join("");
  const calls = listOf(tool_calls)
    .map(objectOf)
    .map((call) => ({ id: textOf(call.id), tool: textOf(call.name), args: objectOf(call.args) }));
  const kind = KINDS[textOf(listOf(saved.id).at(-1)).replace(/Chunk$/u, "")];
  return {
    label: `${kind?.label ?? "?"}: ${typeof name === "string" && name ? `${name}, ` : ""}`,
    content,
    ...(kind?.role && {
      talk: {
        role: kind.role,
        content,
        ...(calls.length > 0 && { calls }),
        ...(typeof tool_call_id === "string" && { id: tool_call_id })
      }
    })
  };
}

/** What stands after these messages, if they are all there, one after the other, and a question follows. */
function afterAll(text: string, start: number, messages: readonly Message[]): string | null {
  let at = start;
  for (const { label, content } of messages) {
    if (!text.startsWith(label + content, at)) return null;
    const end = text.indexOf("\n", at + label.length + content.length);
    // The calls of a model stand behind its words, in the same line.
    const more = text.slice(at + label.length + content.length, end);
    if (end < 0 || (more !== "" && !/^[[{]/u.test(more))) return null;
    at = end + 1;
  }
  return text.startsWith("Human: ", at) ? text.slice(at + "Human: ".length) : null;
}

const textsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(textsIn)
      : [];

/**
 * Some boxes save what the model has filled in as it is, others under `query`. A tool that takes a single text saves only
 * that text.
 */
function argsOf(saved: Json, { parameters }: Tool): Json {
  const fields = Object.keys(objectOf(parameters.properties));
  if (fields.some((field) => field !== "input" && field in saved)) return saved;
  const { query } = saved;
  if (isObject(query)) return query;
  if (typeof query !== "string") return saved;
  try {
    const read: unknown = JSON.parse(query);
    if (isObject(read)) return read;
  } catch {
    // It is a text.
  }
  return { input: query };
}

function answerOf(run: Json): string {
  const items = listOf(listOf(objectOf(run.data)[LINKS.tool])[0]).map(
    (item) => objectOf(item).json
  );
  if (run.error !== undefined && items.length === 0)
    return `Error: ${textOf(objectOf(run.error).message) || "the tool has failed"}`;
  const only = items.length === 1 ? objectOf(items[0]) : {};
  const { response } = only;
  if (Object.keys(only).length === 1 && response !== undefined)
    return typeof response === "string" ? response : JSON.stringify(response);
  return JSON.stringify(items);
}
