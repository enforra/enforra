import { createBaselineTool } from "./baseline.js";
import { sanitizeEndpoint } from "./endpoint.js";
import { deterministicHash } from "./fingerprint.js";
import { collectOtherFields, isRecord } from "./normalize.js";
import type { BaselineTool, ToolDefinition } from "./types.js";

/** Version 0.1.0 did not store anything about the fields that it did not know. */
export function isFromOlderVersion(entry: BaselineTool): boolean {
  return entry.otherFields === undefined;
}

/**
 * What version 0.1.0 would have stored for this tool. A baseline of that version is compared with it,
 * because a difference between the versions would look like a change of the tool.
 */
export function createOlderBaselineTool(tool: ToolDefinition): BaselineTool {
  const { server, ...entry } = createBaselineTool({
    ...tool,
    input_schema: undefined,
    parameters: undefined
  });
  const endpoint = storedByOlderVersion(endpointOf(tool));

  return {
    ...entry,
    otherFields: undefined,
    server: {
      name: server?.name,
      endpointFingerprint: endpoint ? deterministicHash(endpoint) : undefined
    }
  };
}

/** The fields of a tool in which a change cannot be seen with a baseline of version 0.1.0. */
export function fieldsOlderVersionMissed(tool: ToolDefinition): string[] {
  const schemaName = ["inputSchema", "input_schema", "parameters"].find((name) =>
    isRecord(tool[name])
  );
  const endpoint = endpointOf(tool);

  return [
    ...Object.keys(collectOtherFields(tool)),
    ...(schemaName === undefined || schemaName === "inputSchema" ? [] : [schemaName]),
    ...(storedByOlderVersion(endpoint) === sanitizeEndpoint(endpoint) ? [] : ["endpoint"])
  ];
}

function endpointOf(tool: ToolDefinition): string | undefined {
  return tool.server?.endpoint ?? tool.endpoint ?? undefined;
}

function storedByOlderVersion(endpoint: string | undefined): string | undefined {
  return endpoint === undefined ? undefined : cleaned(cleaned(endpoint));
}

/** It took every text for an address, so only "acme/files" was left of "npx -y @acme/files". */
function cleaned(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    url.search = "";
    url.hash = "";
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    const text = endpoint.split(/[?#]/)[0] ?? "";
    const [, scheme = "", host = "", path = ""] = /^(.*?:\/\/)?([^/]*)(.*)$/s.exec(text) ?? [];
    return `${scheme}${host.slice(host.indexOf("@") + 1)}${path}`;
  }
}
