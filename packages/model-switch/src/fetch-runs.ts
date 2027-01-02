import { isObject, listOf, objectOf, textOf } from "./values.js";

export interface N8n {
  /** Such as `https://your-name.app.n8n.cloud`. */
  url: string;
  key: string;
  fetch?: typeof fetch;
}

const PAGE = 20;
const TIMEOUT_MS = 60_000;

/** Fetches the newest successful runs, with everything n8n has saved about them. Only reads. */
export async function fetchRuns(
  { url, key, fetch: load = fetch }: N8n,
  { workflow, limit }: { workflow?: string; limit: number }
): Promise<unknown[]> {
  const found: unknown[] = [];
  let cursor = "";
  while (found.length < limit) {
    const address = new URL("api/v1/executions", url.endsWith("/") ? url : `${url}/`);
    const asked = {
      includeData: "true",
      status: "success",
      limit: String(Math.min(PAGE, limit - found.length))
    };
    for (const [name, value] of Object.entries({
      ...asked,
      ...(workflow && { workflowId: workflow }),
      ...(cursor && { cursor })
    })) {
      address.searchParams.set(name, value);
    }
    const response = await load(address, {
      headers: { "X-N8N-API-KEY": key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error"
    }).catch(() => {
      // Node says only "fetch failed", also when the address leads to another one.
      throw new Error(
        `No answer from ${address.origin}. Is this the exact address of your n8n, with https:// and without a redirect, and can this computer reach it?`
      );
    });
    if (!response.ok) throw new Error(whatIsWrong(response.status));
    const answer: unknown = await response.json().catch(() => null);
    if (!isObject(answer) || !Array.isArray(answer.data))
      throw new Error(
        "This address does not answer like n8n. Is it the address of your n8n, without /home or /workflow behind it?"
      );
    found.push(...listOf(answer.data));
    cursor = textOf(objectOf(answer).nextCursor);
    if (!cursor) break;
  }
  return found;
}

function whatIsWrong(status: number): string {
  if (status === 401)
    return "n8n does not know this API key. Make one in n8n under Settings, n8n API.";
  if (status === 403)
    return "This API key may not read executions. In n8n, give it the scopes execution:list and execution:read.";
  if (status === 404) return "n8n has no API at this address, or its public API is switched off.";
  return `n8n answered with status ${status}.`;
}
