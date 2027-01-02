/**
 * `$fromAI('amount', 'How much to pay back', 'number')` is how a tool in n8n says what the model fills in.
 * n8n reads the same calls out of all settings of the tool.
 */
export interface Asked {
  key: string;
  description: string;
  type: "string" | "number" | "boolean" | "json";
  isOptional: boolean;
}

const START = /\$fromAI\s*\(\s*/giu;
const TYPES = new Set(["string", "number", "boolean", "json"]);

export function askedIn(text: string): Asked[] {
  const found: Asked[] = [];
  for (const start of text.matchAll(START)) {
    const parts = argumentsFrom(text, start.index + start[0].length);
    const [key = "", description = "", type = "string"] = parts;
    if (!key) continue;
    const kind = type.toLowerCase();
    found.push({
      key,
      description,
      type: TYPES.has(kind) ? (kind as Asked["type"]) : "string",
      isOptional: parts.length > 3
    });
  }
  return found;
}

/** Everything up to the bracket that closes the call, cut at the commas that are not inside of quotes. */
function argumentsFrom(text: string, from: number): string[] {
  const parts: string[] = [];
  let part = "";
  let quote = "";
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const letter = text[at] ?? "";
    if (quote) {
      if (letter === "\\") {
        part += text[at + 1] ?? "";
        at += 1;
      } else if (letter === quote) quote = "";
      else part += letter;
    } else if (letter === "'" || letter === '"' || letter === "`") {
      quote = letter;
      part = "";
    } else if (letter === "," && depth === 0) {
      parts.push(part.trim());
      part = "";
    } else if (letter === ")" && depth === 0) {
      if (part.trim() || parts.length > 0) parts.push(part.trim());
      return parts;
    } else {
      if (letter === "(") depth += 1;
      if (letter === ")") depth -= 1;
      part += letter;
    }
  }
  return []; // The call is never closed.
}
