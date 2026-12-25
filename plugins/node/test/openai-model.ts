/** A model that follows a script. A step is a list of tool calls, or the final answer. */
import {
  Usage,
  type AgentInputItem,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent
} from "@openai/agents";

export type Step = [name: string, args: Record<string, unknown> | string][] | string;

export class ScriptedModel implements Model {
  seen: AgentInputItem[][] = [];

  constructor(readonly script: Step[]) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(typeof request.input === "string" ? [] : [...request.input]);
    const turn = this.seen.length;
    const step = this.script[turn - 1] ?? "the script is over";
    const output: ModelResponse["output"] =
      typeof step === "string"
        ? [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: step }]
            }
          ]
        : step.map(([name, args], n) => ({
            type: "function_call",
            callId: `call_${Math.random()}_${n}`,
            name,
            status: "completed",
            arguments: typeof args === "string" ? args : JSON.stringify(args)
          }));
    return { usage: new Usage(), output };
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const { output } = await this.getResponse(request);
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    yield { type: "response_done", response: { id: "r", usage, output } } as StreamEvent;
  }

  /** What the model was told about its tool calls so far. */
  told(): string[] {
    return (this.seen.at(-1) ?? []).flatMap((item) => {
      if (item.type !== "function_call_result") return [];
      const { output } = item;
      return [
        typeof output === "object" && "text" in output ? output.text : JSON.stringify(output)
      ];
    });
  }
}
