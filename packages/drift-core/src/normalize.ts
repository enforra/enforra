import { hideSecrets, sanitizeEndpoint } from "./endpoint.js";
import type { ToolDefinition } from "./types.js";

/** The input schema as Enforra and MCP call it, as the Anthropic API does, and as the OpenAI API does. */
const schemaNames = ["inputSchema", "input_schema", "parameters"] as const;

const knownFields: ReadonlySet<string> = new Set([
  "name",
  "description",
  "permissions",
  "capabilities",
  "riskTags",
  "endpoint",
  "server",
  "metadata"
]);
const knownServerFields: ReadonlySet<string> = new Set(["name", "endpoint"]);

/** Normalize a tool definition for deterministic hashing and comparisons. An empty field (null) counts as missing. */
export function normalizeTool(tool: ToolDefinition): ToolDefinition {
  const normalized: ToolDefinition = {
    name: tool.name
  };
  const schemaName = usedSchemaName(tool);

  if (isGiven(tool.description)) {
    normalized.description = tool.description;
  }
  if (schemaName !== undefined) {
    normalized.inputSchema = tool[schemaName] as Record<string, unknown>;
  }
  if (isGiven(tool.permissions)) {
    normalized.permissions = [...tool.permissions].sort();
  }
  if (isGiven(tool.capabilities)) {
    normalized.capabilities = [...tool.capabilities].sort();
  }
  if (isGiven(tool.riskTags)) {
    normalized.riskTags = [...tool.riskTags].sort();
  }
  if (isGiven(tool.endpoint)) {
    normalized.endpoint = sanitizeEndpoint(tool.endpoint);
  }
  if (isGiven(tool.server)) {
    normalized.server = {
      name: tool.server.name ?? undefined,
      endpoint: sanitizeEndpoint(tool.server.endpoint ?? undefined)
    };
  }
  if (isGiven(tool.metadata)) {
    normalized.metadata = tool.metadata;
  }
  return normalized;
}

/** Everything that `normalizeTool` leaves out. A change in there has to be seen, whatever it means. */
export function collectOtherFields(tool: ToolDefinition): Record<string, unknown> {
  const schemaName = usedSchemaName(tool);
  const server = Object.entries(tool.server ?? {})
    .filter(([name]) => !knownServerFields.has(name))
    .map(([name, value]): [string, unknown] => [`server.${name}`, value]);
  const own = Object.entries(tool).filter(
    ([name]) =>
      (!knownFields.has(name) && name !== schemaName) ||
      // Beside the endpoint of its server, the one of the tool is not compared elsewhere.
      (name === "endpoint" && isGiven(tool.server?.endpoint))
  );

  return Object.fromEntries(
    [...own, ...server]
      .filter(([, value]) => isGiven(value))
      .map(([name, value]) => [name, hideSecrets(name, value)])
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
  );
}

function usedSchemaName(tool: ToolDefinition): (typeof schemaNames)[number] | undefined {
  return schemaNames.find((name) => isRecord(tool[name]));
}

function isGiven<T>(value: T): value is NonNullable<T> {
  return value !== undefined && value !== null;
}

/**
 * Extract required argument names from an input schema.
 * Reads the "required" field if the schema is a JSON Schema object.
 */
export function extractRequiredArgs(schema: Record<string, unknown> | undefined): string[] {
  if (schema === undefined) {
    return [];
  }
  const required = schema["required"];
  if (!Array.isArray(required)) {
    return [];
  }
  return required.filter((v): v is string => typeof v === "string").sort();
}

/**
 * Extract argument names that look sensitive from an input schema.
 * Checks property names against common sensitive patterns.
 */
const sensitivePatterns = [
  "token",
  "secret",
  "api_key",
  "apikey",
  "password",
  "credential",
  "private_key",
  "privatekey",
  "auth",
  "authorization",
  "bearer",
  "sudo"
];

export function extractSensitiveArgs(schema: Record<string, unknown> | undefined): string[] {
  if (schema === undefined) {
    return [];
  }
  const properties = schema["properties"];
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    return [];
  }
  const propNames = Object.keys(properties as Record<string, unknown>);
  return propNames
    .filter((name) => {
      // "author" contains "auth" but is not a secret. "authorize" and "authorisation" still count, and so does "authOrigin".
      const lower = name
        .replace(/author(?!i[sz])|Author(?!i[sz])|AUTHOR(?!I[SZ])/g, "")
        .toLowerCase();
      return sensitivePatterns.some((pattern) => lower.includes(pattern));
    })
    .sort();
}

/** Check if a value is a plain record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
