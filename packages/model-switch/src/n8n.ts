import { toolOf, type Node, type Tool } from "./tools.js";
import { isObject, listOf, objectOf, textOf, type Json } from "./values.js";

export interface Step {
  tool: string;
  args: Json;
  /** What the tool answered, as the model reads it. */
  answer: string;
}

export interface Talk {
  role: "user" | "assistant";
  content: string;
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
const LINKS = { model: "ai_languageModel", tool: "ai_tool", parser: "ai_outputParser" } as const;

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
      listOf(runData[agent.name]).forEach((agentRun) => {
        const read = readAgentRun({
          id,
          execution,
          workflow,
          nodes,
          runData,
          agent,
          agentRun: objectOf(agentRun)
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
}

/** A text says why this run cannot be used. */
function readAgentRun({
  id,
  execution,
  workflow,
  nodes,
  runData,
  agent,
  agentRun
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
  // In a loop an agent runs several times. n8n does not say which of its runs a call belongs to, but it counts them all in order.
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
      .filter(
        (run) =>
          objectOf(listOf(run.source)[0]).previousNode === agent.name &&
          order(run) > begins &&
          order(run) < ends
      );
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
  const { system, talk } = readTalk(spoken);
  if (talk.length === 0 || talk.at(-1)?.role !== "user")
    return "the saved text does not show what was asked";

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
    )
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
  const maxTokens = number(options.maxTokens);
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

/** n8n saves what the model has read as one text: "System: ...", then "Human: ..." and "AI: ..." by turns. */
export function readTalk(text: string): { system: string; talk: Talk[] } {
  const parts = [...text.matchAll(/^(System|Human|AI|Tool): /gmu)];
  let system = "";
  const talk: Talk[] = [];
  parts.forEach((part, index) => {
    const content = text
      .slice(part.index + part[0].length, parts[index + 1]?.index ?? text.length)
      .replace(/\n$/u, "");
    if (part[1] === "System") system += (system ? "\n" : "") + content;
    else if (part[1] === "Human") talk.push({ role: "user", content });
    else if (part[1] === "AI") talk.push({ role: "assistant", content });
  });
  return { system, talk };
}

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
