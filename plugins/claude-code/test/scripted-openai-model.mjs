/** Answers Codex like the Responses API of OpenAI, with a script instead of a model. */
import { createServer } from "node:http";

export class ScriptedModel {
  /** What Codex told the model about each tool call: { call_1_1: 'text', call_sub1_1: 'text', ... } */
  told = {};
  #steps = 0;

  /**
   * Each step is a list of tool calls such as [['exec_command', { cmd: 'ls' }]], or a last word. A patch is a text. A
   * subagent works at the same time, so it has a script of its own.
   */
  constructor(script, scriptOfSubagent = []) {
    const [open, openOfSubagent] = [[...script], [...scriptOfSubagent]];
    this.server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request.setEncoding("utf8")) text += chunk;
      if (request.method !== "POST" || !request.url.endsWith("/responses"))
        return response.writeHead(404).end("{}");
      JSON.parse(text).input.forEach((item) => this.#listen(item));
      const isSubagent = "x-openai-subagent" in request.headers;
      const step = (isSubagent ? openOfSubagent : open).shift() ?? "Done.";
      const number = isSubagent
        ? `sub${scriptOfSubagent.length - openOfSubagent.length}`
        : script.length - open.length;
      this.#steps += 1;
      return answer(
        response,
        `resp_${this.#steps}`,
        typeof step === "string"
          ? [
              {
                type: "message",
                role: "assistant",
                id: `msg_${this.#steps}`,
                content: [{ type: "output_text", text: step }]
              }
            ]
          : step.map(([name, input], n) => ({
              call_id: `call_${number}_${n + 1}`,
              ...callOf(name, input)
            }))
      );
    });
  }

  async start() {
    await new Promise((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }

  #listen({ type, call_id: id, output }) {
    if (type?.endsWith("_output"))
      this.told[id] = typeof output === "string" ? output : JSON.stringify(output);
  }
}

/** The tool "spawn_agent" of the group "multi_agent_v1" is written multi_agent_v1/spawn_agent here. */
function callOf(tool, input) {
  if (typeof input === "string") return { type: "custom_tool_call", name: tool, input };
  const [name, namespace] = tool.split("/").reverse();
  return { type: "function_call", name, namespace, arguments: JSON.stringify(input) };
}

function answer(response, id, items) {
  const send = (event) =>
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send({ type: "response.created", response: { id } });
  for (const item of items) send({ type: "response.output_item.done", item });
  send({
    type: "response.completed",
    response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
  });
  response.end();
}
