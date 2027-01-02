import { askedIn } from "./from-ai.js";
import { isObject, listOf, objectOf, textOf, type Json } from "./values.js";

/** A box in a workflow, as n8n saves it. */
export interface Node {
  name: string;
  type: string;
  typeVersion: number;
  parameters: Json;
}

export interface Tool {
  /** The name of the box in n8n. */
  node: string;
  /** The name that the model sees. */
  name: string;
  description: string;
  /** A JSON Schema of what the model fills in. */
  parameters: Json;
  /** It only looks something up. Everything else counts as an action. */
  isReading: boolean;
}

/** n8n gives the model the name of the box, with "_" for everything a model does not take. */
export function nameForModel(name: string): string {
  const plain = name.replace(/[^a-zA-Z0-9_-]+/gu, "_");
  return plain.length <= 64 ? plain : plain.slice(0, 64).replace(/[_-]+$/u, "");
}

const ONE_TEXT: Json = {
  type: "object",
  properties: { input: { type: "string" } },
  additionalProperties: false
};
const READY_MADE: Readonly<Record<string, string>> = {
  toolCalculator:
    "Useful for getting the result of a math expression. The input to this tool should be a valid mathematical expression that could be executed by a simple calculator.",
  toolWikipedia:
    "A tool for interacting with and fetching data from the Wikipedia API. Input: a search query.",
  toolSerpApi: "A search engine. Input: a search query.",
  toolSearXng: "A search engine. Input: a search query.",
  toolWolframAlpha: "Answers questions about math, science and facts. Input: a question.",
  toolThink: "Use the tool to think about something. It changes nothing."
};
const LOOKS =
  /^(?:get|find|look|search|list|read|fetch|check|query|calculate|count|show|view|is|has|think|lookup|wikipedia|calculator|serp|wolfram|searx)/u;

const shortType = (type: string): string => type.replace(/^.*\./u, "");
/** A setting can be an expression. We cannot calculate those, so the "=" is all we take away. */
const plain = (value: unknown): string => textOf(value).replace(/^=/u, "").trim();

export function toolOf(node: Node): Tool | null {
  const kind = shortType(node.type);
  const { parameters } = node;
  if (kind === "mcpClientTool") return null; // Its tools are on another server, and not in the workflow.
  const ownName = plain(parameters.name);
  const usesOwnName =
    (kind === "toolWorkflow" && node.typeVersion <= 2.1) ||
    (kind === "toolCode" && node.typeVersion <= 1.1);
  const name = usesOwnName && ownName ? ownName : nameForModel(node.name);
  const asked = askedIn(JSON.stringify(parameters).replace(/\\n/gu, " ").replace(/\\"/gu, '"'));
  const schema =
    kind in READY_MADE
      ? ONE_TEXT
      : asked.length > 0
        ? schemaOf(asked)
        : (writtenSchema(parameters) ??
          (kind === "toolHttpRequest"
            ? placeholders(parameters)
            : isOneText(kind)
              ? ONE_TEXT
              : schemaOf([])));
  return {
    node: node.name,
    name,
    description:
      READY_MADE[kind] ??
      (plain(parameters.toolDescription) ||
        plain(parameters.description) ||
        inWords(kind, parameters)),
    parameters: schema,
    isReading: isReading(kind, name, parameters)
  };
}

const isOneText = (kind: string): boolean =>
  kind === "toolWorkflow" || kind === "toolCode" || kind === "toolVectorStore";

function schemaOf(asked: ReturnType<typeof askedIn>): Json {
  const properties: Json = {};
  const required: string[] = [];
  for (const { key, description, type, isOptional } of asked) {
    if (key in properties) continue;
    const about = description ? { description } : {};
    properties[key] =
      type === "json"
        ? { type: "object", additionalProperties: true, ...about }
        : { type, ...about };
    if (!isOptional) required.push(key);
  }
  return { type: "object", properties, required, additionalProperties: false };
}

/** "Specify Input Schema": as an example, or as a JSON Schema. */
function writtenSchema(parameters: Json): Json | null {
  if (parameters.specifyInputSchema !== true) return null;
  const isManual = parameters.schemaType === "manual";
  try {
    const written: unknown = JSON.parse(
      plain(isManual ? parameters.inputSchema : parameters.jsonSchemaExample)
    );
    if (!isObject(written)) return null;
    return isManual ? written : schemaLike(written);
  } catch {
    return null;
  }
}

function schemaLike(example: unknown): Json {
  if (Array.isArray(example))
    return { type: "array", items: example.length > 0 ? schemaLike(example[0]) : {} };
  if (isObject(example)) {
    const properties = Object.fromEntries(
      Object.entries(example).map(([key, value]) => [key, schemaLike(value)])
    );
    return { type: "object", properties, required: Object.keys(properties) };
  }
  if (typeof example === "number" || typeof example === "boolean") return { type: typeof example };
  return { type: "string" };
}

/** The older HTTP tool writes `{city}` into the address or the body. */
function placeholders(parameters: Json): Json {
  const described = new Map(
    listOf(objectOf(parameters.placeholderDefinitions).values).map((one) => {
      const { name, description, type } = objectOf(one);
      return [textOf(name), { description: textOf(description), type: textOf(type) }] as const;
    })
  );
  const settings = Object.entries(parameters).filter(
    ([key]) => !["placeholderDefinitions", "toolDescription"].includes(key)
  );
  const names = [...JSON.stringify(settings).matchAll(/(?<!\{)\{([A-Za-z_][\w-]*)\}(?!\})/gu)].map(
    ([, name]) => name ?? ""
  );
  const asked = [...new Set([...described.keys(), ...names])].filter((name) => name !== "");
  return schemaOf(
    asked.map((key) => {
      const { description = "", type = "" } = described.get(key) ?? {};
      return {
        key,
        description,
        type: type === "number" || type === "boolean" || type === "json" ? type : "string",
        isOptional: false
      };
    })
  );
}

/** "send message in gmail", as n8n describes a box for which nobody has written anything. */
function inWords(kind: string, { operation, resource }: Json): string {
  const app = kind.replace(/Tool$/u, "");
  return [textOf(operation), textOf(resource), "in", app].filter(Boolean).join(" ");
}

function isReading(kind: string, name: string, { method, operation }: Json): boolean {
  if (kind in READY_MADE || kind === "toolVectorStore") return true;
  if (kind === "httpRequestTool" || kind === "toolHttpRequest")
    return (textOf(method) || "GET").toUpperCase() === "GET";
  if (typeof operation === "string" && operation) return LOOKS.test(operation.toLowerCase());
  return LOOKS.test(name.toLowerCase());
}
