/** Answers Claude Code like the Messages API of Anthropic, with a script instead of a model. */
import { createServer } from "node:http";

export class ScriptedModel {
  /** What Claude Code told the model about each tool call: { toolu_1_0: 'text', ... } */
  told = {};
  #step = 0;

  /** Each step is a list of tool calls such as [['Bash', { command: 'ls' }]], or a last word. */
  constructor(script) {
    this.server = createServer(async (request, response) => {
      let text = "";
      for await (const chunk of request.setEncoding("utf8")) text += chunk;
      if (!/^\/v1\/messages(\?|$)/u.test(request.url)) return response.writeHead(404).end("{}");
      const body = JSON.parse(text);
      body.messages.forEach(({ content }) => this.#listen(content));
      // Claude Code also asks for small things, such as a title. Those requests come without tools.
      const step = body.tools?.length ? (script[this.#step++] ?? "Done.") : "A title";
      return answer(
        response,
        body.model,
        typeof step === "string"
          ? [{ type: "text", text: step }]
          : step.map(([name, input], n) => ({
              type: "tool_use",
              id: `toolu_${this.#step}_${n + 1}`,
              name,
              input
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

  #listen(content) {
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type !== "tool_result") continue;
      this.told[block.tool_use_id] =
        typeof block.content === "string" ? block.content : JSON.stringify(block.content);
    }
  }
}

function answer(response, model, blocks) {
  const stop_reason = blocks[0].type === "text" ? "end_turn" : "tool_use";
  const usage = { input_tokens: 1, output_tokens: 1 };
  const send = (type, data) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  response.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage
    }
  });
  blocks.forEach((block, index) => {
    const isText = block.type === "text";
    send("content_block_start", {
      index,
      content_block: isText ? { type: "text", text: "" } : { ...block, input: {} }
    });
    send("content_block_delta", {
      index,
      delta: isText
        ? { type: "text_delta", text: block.text }
        : { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
    });
    send("content_block_stop", { index });
  });
  send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage });
  send("message_stop", {});
  response.end();
}
