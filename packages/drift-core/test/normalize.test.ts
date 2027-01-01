import { describe, expect, it } from "vitest";
import { extractRequiredArgs, extractSensitiveArgs, normalizeTool } from "../src/index.js";
import type { ToolDefinition } from "../src/index.js";

/** A tool as it can come out of a manifest file, where a field can also be null. */
function fromManifest(value: unknown): ToolDefinition {
  return value as ToolDefinition;
}

describe("normalizeTool", () => {
  it("sorts permissions, capabilities and riskTags", () => {
    const normalized = normalizeTool({
      name: "fs.read",
      permissions: ["write", "read"],
      capabilities: ["shell", "filesystem"],
      riskTags: ["production", "network"]
    });

    expect(normalized.permissions).toEqual(["read", "write"]);
    expect(normalized.capabilities).toEqual(["filesystem", "shell"]);
    expect(normalized.riskTags).toEqual(["network", "production"]);
  });

  it("does not change the tool that it was given", () => {
    const tool: ToolDefinition = {
      name: "fs.read",
      permissions: ["write", "read"],
      capabilities: ["shell", "filesystem"],
      riskTags: ["production", "network"]
    };

    const normalized = normalizeTool(tool);

    expect(tool.permissions).toEqual(["write", "read"]);
    expect(tool.capabilities).toEqual(["shell", "filesystem"]);
    expect(tool.riskTags).toEqual(["production", "network"]);
    expect(normalized.permissions).not.toBe(tool.permissions);
  });

  it.each(["inputSchema", "input_schema", "parameters"])(
    "finds the schema when it is called %s",
    (schemaName) => {
      const schema = { type: "object", required: ["path"] };
      const normalized = normalizeTool(fromManifest({ name: "fs.read", [schemaName]: schema }));

      expect(normalized.inputSchema).toEqual(schema);
      expect(normalized).not.toHaveProperty("input_schema");
      expect(normalized).not.toHaveProperty("parameters");
    }
  );

  it("takes inputSchema when a tool carries the schema under more than one name", () => {
    const normalized = normalizeTool(
      fromManifest({
        name: "fs.read",
        parameters: { type: "object", required: ["fromParameters"] },
        inputSchema: { type: "object", required: ["fromInputSchema"] }
      })
    );

    expect(normalized.inputSchema).toEqual({ type: "object", required: ["fromInputSchema"] });
  });

  it("looks at the next name when the first schema is not an object", () => {
    const normalized = normalizeTool(
      fromManifest({
        name: "fs.read",
        inputSchema: null,
        parameters: { type: "object", required: ["path"] }
      })
    );

    expect(normalized.inputSchema).toEqual({ type: "object", required: ["path"] });
  });

  it("leaves the schema out when there is none that is an object", () => {
    expect(normalizeTool({ name: "fs.read" })).not.toHaveProperty("inputSchema");
    expect(
      normalizeTool(fromManifest({ name: "fs.read", inputSchema: "path" }))
    ).not.toHaveProperty("inputSchema");
  });

  it("leaves a field that is null out", () => {
    const normalized = normalizeTool(
      fromManifest({
        name: "fs.read",
        description: null,
        permissions: null,
        capabilities: null,
        riskTags: null,
        endpoint: null,
        server: null,
        metadata: null
      })
    );

    expect(normalized).toEqual({ name: "fs.read" });
  });

  it("keeps the fields that are given", () => {
    const normalized = normalizeTool({
      name: "fs.read",
      description: "Read a file",
      metadata: { owner: "platform" }
    });

    expect(normalized).toEqual({
      name: "fs.read",
      description: "Read a file",
      metadata: { owner: "platform" }
    });
  });
});

describe("extractRequiredArgs", () => {
  it("gives the required names sorted", () => {
    const schema = { type: "object", required: ["path", "encoding", "mode"] };

    expect(extractRequiredArgs(schema)).toEqual(["encoding", "mode", "path"]);
  });

  it("gives an empty list without a schema", () => {
    expect(extractRequiredArgs(undefined)).toEqual([]);
    expect(extractRequiredArgs({})).toEqual([]);
    expect(extractRequiredArgs({ type: "object" })).toEqual([]);
  });

  it("gives an empty list when required is of a wrong form", () => {
    expect(extractRequiredArgs({ required: "path" })).toEqual([]);
    expect(extractRequiredArgs({ required: null })).toEqual([]);
    expect(extractRequiredArgs({ required: { path: true } })).toEqual([]);
  });

  it("leaves out required entries that are not text", () => {
    expect(extractRequiredArgs({ required: ["path", 42, null, true, "mode"] })).toEqual([
      "mode",
      "path"
    ]);
  });
});

describe("extractSensitiveArgs", () => {
  it("gives the sensitive names sorted and leaves the others out", () => {
    const schema = {
      type: "object",
      properties: {
        query: { type: "string" },
        password: { type: "string" },
        limit: { type: "number" },
        api_key: { type: "string" },
        accessToken: { type: "string" }
      }
    };

    expect(extractSensitiveArgs(schema)).toEqual(["accessToken", "api_key", "password"]);
  });

  it("counts API_Key as sensitive, whatever its capital letters", () => {
    const schema = {
      type: "object",
      properties: { API_Key: { type: "string" }, ApiKey: { type: "string" } }
    };

    expect(extractSensitiveArgs(schema)).toEqual(["API_Key", "ApiKey"]);
  });

  it("gives an empty list without a schema", () => {
    expect(extractSensitiveArgs(undefined)).toEqual([]);
    expect(extractSensitiveArgs({})).toEqual([]);
    expect(extractSensitiveArgs({ type: "object" })).toEqual([]);
  });

  it("gives an empty list when properties is of a wrong form", () => {
    expect(extractSensitiveArgs({ properties: "password" })).toEqual([]);
    expect(extractSensitiveArgs({ properties: null })).toEqual([]);
    expect(extractSensitiveArgs({ properties: ["password"] })).toEqual([]);
  });

  it("does not count author names as sensitive", () => {
    const names = [
      "author",
      "authors",
      "author_name",
      "authorId",
      "coAuthoredBy",
      "AUTHOR_NAME",
      "authorIsAdult",
      "authority"
    ];
    const schema = {
      type: "object",
      properties: Object.fromEntries(names.map((name) => [name, { type: "string" }]))
    };

    expect(extractSensitiveArgs(schema)).toEqual([]);
  });

  it("still counts auth names and author_token as sensitive", () => {
    const names = [
      "auth",
      "authToken",
      "auth_header",
      "oauth",
      "authentication",
      "authorize",
      "authorization",
      "authorisation",
      "AUTHORIZATION",
      "authOrigin",
      "oauthOrg",
      "author_token",
      "accesstoken",
      "mypassword"
    ];
    const schema = {
      type: "object",
      properties: Object.fromEntries(names.map((name) => [name, { type: "string" }]))
    };

    expect(extractSensitiveArgs(schema)).toEqual([...names].sort());
  });
});
