import { describe, expect, it } from "vitest";
import { nameForModel, toolOf, type Node } from "../src/tools.js";
import type { Json } from "../src/values.js";

const node = (type: string, parameters: Json = {}, name = "My Tool", typeVersion = 1): Node => ({
  name,
  type: type.includes(".") ? type : `n8n-nodes-base.${type}`,
  typeVersion,
  parameters
});
const langchain = (type: string): string => `@n8n/n8n-nodes-langchain.${type}`;

describe("nameForModel", () => {
  it.each([
    ["Send an email", "Send_an_email"],
    ["refund-order_2", "refund-order_2"],
    ["Größe & Preis", "Gr_e_Preis"],
    [`${"a".repeat(63)} b`, "a".repeat(63)]
  ])("%s", (name, expected) => expect(nameForModel(name)).toBe(expected));
});

describe("toolOf", () => {
  it("takes what the model fills in from anywhere in the settings", () => {
    const tool = toolOf(
      node("gmailTool", {
        operation: "send",
        resource: "message",
        sendTo: "={{ $fromAI('To', 'Who gets it', 'string') }}",
        options: { cc: "={{ $fromAI('Cc', '', 'string', '') }}", again: "={{ $fromAI('To') }}" }
      })
    );
    expect(tool).toMatchObject({
      name: "My_Tool",
      description: "send message in gmail",
      isReading: false,
      parameters: {
        required: ["To"],
        properties: { To: { type: "string", description: "Who gets it" }, Cc: { type: "string" } }
      }
    });
  });

  it("uses the written description, without the sign of an expression", () => {
    expect(
      toolOf(node("gmailTool", { toolDescription: "=Writes to a customer" }))?.description
    ).toBe("Writes to a customer");
  });

  it.each([
    ["httpRequestTool", {}, true],
    ["httpRequestTool", { method: "POST" }, false],
    ["googleSheetsTool", { operation: "read" }, true],
    ["googleSheetsTool", { operation: "appendOrUpdate" }, false],
    ["slackTool", { operation: "getAll" }, true]
  ])("%s with %j only looks something up: %s", (type, parameters, expected) => {
    expect(toolOf(node(type, parameters))?.isReading).toBe(expected);
  });

  it("judges a workflow or code by its name", () => {
    expect(toolOf(node(langchain("toolWorkflow"), {}, "find customer", 2.2))?.isReading).toBe(true);
    expect(toolOf(node(langchain("toolWorkflow"), {}, "book appointment", 2.2))?.isReading).toBe(
      false
    );
  });

  it("older boxes have a name of their own", () => {
    expect(toolOf(node(langchain("toolWorkflow"), { name: "book" }, "Box", 2))?.name).toBe("book");
    expect(toolOf(node(langchain("toolWorkflow"), { name: "book" }, "Box", 2.2))?.name).toBe("Box");
    expect(toolOf(node(langchain("toolCode"), { name: "sum" }, "Box", 1.1))?.name).toBe("sum");
  });

  it("a tool without any fields takes one text", () => {
    expect(toolOf(node(langchain("toolCode"), {}, "sum"))?.parameters).toMatchObject({
      properties: { input: { type: "string" } }
    });
    expect(toolOf(node(langchain("toolCalculator")))?.description).toContain("math");
  });

  it("reads a schema that somebody has written, as an example or as it is", () => {
    const byExample = {
      specifyInputSchema: true,
      schemaType: "fromJson",
      jsonSchemaExample: '{"id": 7, "tags": ["a"], "deep": {"ok": true}}'
    };
    expect(toolOf(node(langchain("toolCode"), byExample))?.parameters).toEqual({
      type: "object",
      properties: {
        id: { type: "number" },
        tags: { type: "array", items: { type: "string" } },
        deep: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }
      },
      required: ["id", "tags", "deep"]
    });
    const manual = {
      specifyInputSchema: true,
      schemaType: "manual",
      inputSchema: '{"type":"object","properties":{"a":{"type":"string"}}}'
    };
    expect(toolOf(node(langchain("toolCode"), manual))?.parameters).toEqual({
      type: "object",
      properties: { a: { type: "string" } }
    });
    expect(
      toolOf(
        node(langchain("toolCode"), {
          specifyInputSchema: true,
          schemaType: "manual",
          inputSchema: "{"
        })
      )?.parameters
    ).toMatchObject({ properties: { input: {} } });
  });

  it("the older HTTP tool has its fields in curly brackets", () => {
    const tool = toolOf(
      node(langchain("toolHttpRequest"), {
        toolDescription: "The weather in {nowhere}",
        url: "https://api.example/{city}?unit={unit}&x={{ $json.x }}",
        placeholderDefinitions: {
          values: [{ name: "city", description: "A city", type: "string" }]
        }
      })
    );
    expect(tool?.parameters).toMatchObject({
      required: ["city", "unit"],
      properties: { city: { type: "string", description: "A city" }, unit: { type: "string" } }
    });
  });

  it("does not guess what an MCP server offers", () => {
    expect(toolOf(node(langchain("mcpClientTool")))).toBeNull();
  });
});
