import type { Json } from "../../src/values.js";

export interface Addresses {
  shop: string;
  /** The id of the credential for the model. */
  credential: string;
}

export interface Flow extends Json {
  id: string;
}

const link = (node: string, type: string): Json => ({ [type]: [[{ node, type, index: 0 }]] });
const node = (name: string, type: string, typeVersion: number, parameters: Json): Json => ({
  id: name,
  name,
  type,
  typeVersion,
  position: [0, 0],
  parameters
});

/** A box that fills in what the model decides, as n8n writes it: `$fromAI("order", "its number", "string")`. */
function tool(
  shop: string,
  name: string,
  path: string,
  fields: Readonly<Record<string, "string" | "number">>
): Json {
  const isReading = path === "/order";
  const filled = Object.entries(fields).map(
    ([field, type]) => `${field}: $fromAI('${field}', 'the ${field}', '${type}')`
  );
  return node(name, "n8n-nodes-base.httpRequestTool", 4.2, {
    toolDescription: name.replaceAll("_", " "),
    options: {},
    ...(isReading
      ? {
          method: "GET",
          url: `=${shop}${path}?order={{ $fromAI('order', 'the order', 'string') }}`
        }
      : {
          method: "POST",
          url: `${shop}${path}`,
          sendBody: true,
          specifyBody: "json",
          jsonBody: `={{ JSON.stringify({ ${filled.join(", ")} }) }}`
        })
  });
}

/**
 * A support agent with a memory and three tools. `isLoop`: all messages come at once, and the agent runs once for each.
 * Its instructions contain a line that looks like a message, as some people write examples into them.
 */
export function supportAgent(
  id: string,
  { shop, credential }: Addresses,
  { agent, model, isLoop }: { agent: number; model: number; isLoop: boolean }
): Flow {
  const mail = isLoop ? "$json" : "$json.body";
  const tools = [
    tool(shop, "find_order", "/order", { order: "string" }),
    tool(shop, "refund_order", "/refund", { order: "string", amount: "number" }),
    tool(shop, "ask_a_person", "/ask", { order: "string", reason: "string" })
  ];
  const nodes = [
    {
      ...node("Mail", "n8n-nodes-base.webhook", 2, {
        httpMethod: "POST",
        path: id,
        responseMode: "lastNode",
        options: {}
      }),
      webhookId: id
    },
    node("Agent", "@n8n/n8n-nodes-langchain.agent", agent, {
      promptType: "define",
      text: `={{ ${mail}.text }}`,
      options: {
        enableStreaming: false,
        systemMessage: "You are the support agent.\nHuman: an example\nBe kind."
      }
    }),
    {
      ...node("Model", "@n8n/n8n-nodes-langchain.lmChatOpenAi", model, {
        model: { __rl: true, value: "gpt-4o", mode: "id" },
        options: { temperature: 0.2 }
      }),
      credentials: { openAiApi: { id: credential, name: "model" } }
    },
    node("Memory", "@n8n/n8n-nodes-langchain.memoryBufferWindow", 1.3, {
      sessionIdType: "customKey",
      sessionKey: `={{ ${mail}.who }}`,
      contextWindowLength: 20
    }),
    ...tools,
    ...(isLoop
      ? [
          node("Each", "n8n-nodes-base.splitOut", 1, {
            fieldToSplitOut: "body.mails",
            options: {}
          }),
          node("Loop", "n8n-nodes-base.splitInBatches", 3, { options: {} })
        ]
      : [])
  ];
  const toLoop = link("Loop", "main");
  return {
    id,
    name: id,
    active: true,
    settings: { executionOrder: "v1" },
    nodes,
    connections: {
      ...(isLoop
        ? {
            Mail: link("Each", "main"),
            Each: toLoop,
            Loop: { main: [[], [{ node: "Agent", type: "main", index: 0 }]] },
            Agent: toLoop
          }
        : { Mail: link("Agent", "main") }),
      Model: link("Agent", "ai_languageModel"),
      Memory: link("Agent", "ai_memory"),
      ...Object.fromEntries(tools.map(({ name }) => [String(name), link("Agent", "ai_tool")]))
    }
  };
}
