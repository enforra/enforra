/** A chat model that follows a script. A step is a list of tool calls, or the final answer. */
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";

export type Step = [name: string, args: Record<string, unknown>][] | string;

export class ScriptedModel extends BaseChatModel {
  seen: BaseMessage[][] = [];

  constructor(readonly script: Step[]) {
    super({});
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    const turn = this.seen.length;
    const step = this.script[turn - 1] ?? "the script is over";
    const message =
      typeof step === "string"
        ? new AIMessage(step)
        : new AIMessage({
            content: "",
            tool_calls: step.map(([name, args], n) => ({
              name,
              args,
              id: `call_${turn}_${n}`,
              type: "tool_call" as const
            }))
          });
    return { generations: [{ message, text: "" }] };
  }

  override _llmType(): string {
    return "scripted";
  }
}
