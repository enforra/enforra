import type { Json } from "../src/values.js";
import { fakeOpenAi } from "./fake-openai.js";

/** Answers like the Messages API of Anthropic, one after the other. */
export function fakeClaude(
  ...answers: Parameters<typeof fakeOpenAi>
): ReturnType<typeof fakeOpenAi> {
  const fake = fakeOpenAi(...answers);
  const connection = {
    ...fake.connection,
    key: "sk-ant-made-up",
    baseUrl: "https://claude.example/v1"
  };
  return { ...fake, connection };
}

const answers = (content: Json[], stop_reason: string): Response =>
  Response.json({ type: "message", role: "assistant", content, stop_reason });
export const thinks = { type: "thinking", thinking: "", signature: "signed" };
export const claudeSays = (text: string, stopReason = "end_turn"): Response =>
  answers([{ type: "text", text }], stopReason);
export const claudeCalls = (...list: Array<[tool: string, args: Json]>): Response =>
  answers(
    [
      thinks,
      { type: "text", text: "One moment." },
      ...list.map(([name, input], index) => ({
        type: "tool_use",
        id: `toolu_${index}`,
        name,
        input
      }))
    ],
    "tool_use"
  );
export const claudeRefuses = (message: string, status = 400): Response =>
  Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status });
