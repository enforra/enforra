/**
 * LangChain: checks every tool call of an agent.
 *
 *     import { enforraMiddleware } from '@enforra/guard/langchain';
 *
 *     const agent = createAgent({ model, tools, middleware: [enforraMiddleware({ agentKey: 'support-agent' })] });
 *
 * Put it last in the list. Then it sees a call exactly as the tool gets it, and also every repeat of a call.
 * Needs langchain 1.x.
 */
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import {
  createMiddleware,
  HumanMessage,
  ToolInvocationError,
  ToolMessage,
  type AgentMiddleware,
  type BaseMessage
} from "langchain";
import {
  Blocked,
  Guard,
  refuseUnchecked,
  type Args,
  type GuardOptions,
  type ToolDescription
} from "./guard.js";
import { MAYBE_USED, NOT_SHOWN, type Conversation } from "./request.js";
import type { SecondLook } from "./second-look.js";

/** What this needs of a chat model of LangChain. */
type ChatModel = {
  invoke(
    messages: [role: string, text: string][],
    options: { signal: AbortSignal; callbacks: []; tags: string[] }
  ): Promise<{ text: string }>;
};

export type EnforraMiddlewareOptions = Omit<GuardOptions, "secondLook"> & {
  /** As for the Guard, or simply a chat model of LangChain: `secondLook: new ChatOpenAI({ model: 'gpt-5-mini' })`. */
  secondLook?: SecondLook | ChatModel;
  /** Names of tools the model provider runs on its own servers. Nobody can check those. */
  unchecked?: readonly string[];
  /**
   * LangChain turns the error of a tool into a message for the model, but only as long as no middleware wraps tool
   * calls. This one keeps it that way. Set this to true when another middleware, such as toolRetryMiddleware, has to
   * see the error itself.
   */
  throwToolErrors?: boolean;
};

export function enforraMiddleware(options: EnforraMiddlewareOptions = {}): AgentMiddleware {
  const { unchecked, throwToolErrors, secondLook, ...settings } = options;
  const guard = new Guard(
    secondLook === undefined
      ? settings
      : {
          ...settings,
          secondLook: typeof secondLook === "function" ? secondLook : asking(secondLook)
        }
  );

  /** The tools of this agent that nobody can check. What they have found, such as on the web, is in none of the messages. */
  const ofTheProvider = new Set<string>();

  function learn(tools: readonly unknown[]): void {
    const names = tools.filter((tool) => !isLocalTool(tool)).map(providerToolName);
    refuseUnchecked(names, unchecked);
    for (const name of names) ofTheProvider.add(name);
    guard.register(
      tools
        .filter(isLocalTool)
        .filter((tool) => !guard.isRegistered(tool.name))
        .map(describe)
    );
  }

  return createMiddleware({
    name: "EnforraMiddleware",

    wrapModelCall: (request, handler) => {
      learn(request.tools);
      return handler(request);
    },

    wrapToolCall: async (request, handler) => {
      const { toolCall, runtime } = request;
      if (request.tool) learn([request.tool]);
      const answer = (content: string): ToolMessage =>
        new ToolMessage({
          content,
          name: toolCall.name,
          tool_call_id: toolCall.id ?? "",
          status: "error"
        });
      try {
        const outcome = await guard.run(
          toolCall.name,
          toolCall.args as Args,
          async (args) => {
            try {
              return { result: await handler({ ...request, toolCall: { ...toolCall, args } }) };
            } catch (error) {
              if (isPause(error)) return { pause: error };
              throw error;
            }
          },
          {
            conversation: conversationOf(request.state?.messages, ofTheProvider),
            signal: runtime.signal,
            failure: ({ result }) =>
              ToolMessage.isInstance(result) && result.status === "error" ? "ToolError" : undefined
          }
        );
        if ("pause" in outcome) throw outcome.pause;
        return outcome.result;
      } catch (error) {
        if (error instanceof Blocked) return answer(error.message); // the model gets the reason and can go on
        if (throwToolErrors || isPause(error) || runtime.signal?.aborted) throw error;
        return answer(
          error instanceof ToolInvocationError
            ? error.message
            : `${error}\n Please fix your mistakes.`
        );
      }
    }
  });
}

/** Its answer is no part of the run, so nobody who streams the agent sees it. */
const asking =
  (model: ChatModel): SecondLook =>
  async ({ system, prompt }, { signal }) =>
    (
      await model.invoke(
        [
          ["system", system],
          ["human", prompt]
        ],
        { signal, callbacks: [], tags: ["nostream", "langsmith:nostream"] }
      )
    ).text;

/**
 * LangChain marks what stands there in the name of the user and was not typed by the user: its summary of a long conversation, which
 * a model has made out of everything it had read, or what a task in the background has found.
 */
function addedBy({ additional_kwargs: { lc_source: source } }: BaseMessage): string | undefined {
  if (source === "summarization") return "the summary of the conversation";
  return typeof source === "string" && source !== "" ? `a message of ${source}` : undefined;
}

/** What the user wrote and what the tools have answered, out of the messages of the agent. */
function conversationOf(
  messages: readonly BaseMessage[] = [],
  ofTheProvider: Iterable<string> = []
): Conversation {
  const asked: string[] = [];
  const answers: { tool: string; text: string }[] = [];
  // In a graph of several agents, each of them often hands on its result in the name of a human, with a name of its own. When
  // everybody has one, it is a chat of several people.
  const hasOtherAgents = messages.some(
    (message) => HumanMessage.isInstance(message) && !message.name && !addedBy(message)
  );
  for (const message of messages) {
    if (ToolMessage.isInstance(message)) {
      answers.push({
        tool: message.name ?? "",
        text: message.text || (message.content.length > 0 ? NOT_SHOWN : "")
      });
    } else if (HumanMessage.isInstance(message)) {
      const other = addedBy(message) ?? (hasOtherAgents ? message.name : undefined);
      if (other) answers.push({ tool: other, text: message.text });
      else asked.push(message.text);
    }
  }
  for (const tool of ofTheProvider) answers.push({ tool, text: MAYBE_USED });
  return { asked, answers };
}

/** Thrown when a tool pauses the whole graph, to ask the user something for example. That is not an error. */
function isPause(error: unknown): boolean {
  return error instanceof Error && "is_bubble_up" in error && error.is_bubble_up === true;
}

type LocalTool = {
  name: string;
  description?: string;
  schema?: Parameters<typeof toJsonSchema>[0];
  invoke: unknown;
};

/** Everything else is a description of a tool that the model provider runs. */
function isLocalTool(tool: unknown): tool is LocalTool {
  return (
    typeof tool === "object" &&
    tool !== null &&
    "invoke" in tool &&
    typeof tool.invoke === "function"
  );
}

function providerToolName(tool: unknown): string {
  const { name, type } = tool as { name?: unknown; type?: unknown };
  return String(name ?? type);
}

/** With the parameters as the model sees them. */
function describe(tool: LocalTool): ToolDescription {
  let inputSchema: Args | undefined;
  try {
    inputSchema = tool.schema && (toJsonSchema(tool.schema) as Args);
  } catch {
    // An unusual tool. Its name and description have to do.
  }
  return { name: tool.name, description: tool.description, inputSchema, system: "langchain" };
}
