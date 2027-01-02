import type { Connection } from "../src/model.js";
import { objectOf, type Json } from "../src/values.js";

export interface Asked {
  url: string;
  headers: Headers;
  body: Json;
}

/** Answers like OpenAI, one after the other. An answer can be a function of what was asked. */
export function fakeOpenAi(...answers: Array<Response | Error | ((asked: Asked) => Response)>): {
  connection: Connection;
  asked: Asked[];
  waited: number[];
} {
  const asked: Asked[] = [];
  const waited: number[] = [];
  const load: typeof fetch = (url, options) => {
    const one: Asked = {
      url: String(url),
      headers: new Headers(options?.headers),
      body: objectOf(JSON.parse(String(options?.body)))
    };
    asked.push(one);
    const answer = answers[Math.min(asked.length, answers.length) - 1];
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(
      typeof answer === "function" ? answer(one) : (answer ?? new Response("{}")).clone()
    );
  };
  const wait = (milliseconds: number): Promise<void> => {
    waited.push(milliseconds);
    return Promise.resolve();
  };
  return {
    connection: { key: "sk-made-up", baseUrl: "https://models.example/v1/", fetch: load, wait },
    asked,
    waited
  };
}

export const says = (content: string): Response =>
  Response.json({ choices: [{ message: { role: "assistant", content } }] });
export const calls = (...list: Array<[tool: string, args: Json | string]>): Response =>
  Response.json({
    choices: [
      {
        message: {
          content: null,
          tool_calls: list.map(([name, args], index) => ({
            id: `call_${index}`,
            type: "function",
            function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) }
          }))
        }
      }
    ]
  });
export const refuses = (message: string, param: string | null = null, status = 400): Response =>
  Response.json({ error: { message, param } }, { status });
