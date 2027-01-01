import type { Step } from "./n8n.js";
import type { Tool } from "./tools.js";
import { stable, type Json } from "./values.js";

export interface Difference {
  /** `action`: something happens, or does not, or happens otherwise. `small`: it reads something else, or says it in other words. */
  weight: "action" | "small";
  words: string;
}

const LONG = { characters: 60, words: 6 };

export function compare(
  before: readonly Step[],
  after: readonly Step[],
  tools: readonly Tool[]
): Difference[] {
  const names = [...new Set([...before, ...after].map(({ tool }) => tool))];
  return names.flatMap((name) => {
    const weight =
      tools.find((tool) => tool.name === name)?.isReading === true ? "small" : "action";
    const [was, is] = [before, after].map((steps) => steps.filter(({ tool }) => tool === name)) as [
      Step[],
      Step[]
    ];
    if (is.length === 0)
      return [{ weight, words: `no longer calls ${name}${withArguments(was)}` } as const];
    if (was.length === 0)
      return [
        { weight, words: `calls ${name}, which it did not do before${withArguments(is)}` } as const
      ];
    if (was.length !== is.length) {
      return [
        {
          weight,
          words: `calls ${name} ${times(is.length)} and not ${times(was.length)}${withArguments(is)}`
        } as const
      ];
    }
    return pairs(was, is).flatMap(([old, now]) => argumentsOf(name, old.args, now.args, weight));
  });
}

const times = (count: number): string =>
  count === 1 ? "once" : count === 2 ? "twice" : `${count} times`;

/** The same calls in another order are no difference. So each call is first put beside one that is equal. */
function pairs(before: readonly Step[], after: readonly Step[]): Array<[Step, Step]> {
  const left = [...after];
  const open: Step[] = [];
  for (const step of before) {
    const same = left.findIndex(({ args }) => stable(args) === stable(step.args));
    if (same >= 0) left.splice(same, 1);
    else open.push(step);
  }
  return open.flatMap((step, index) => {
    const other = left[index];
    return other ? [[step, other] as [Step, Step]] : [];
  });
}

function argumentsOf(
  tool: string,
  before: Json,
  after: Json,
  weight: Difference["weight"]
): Difference[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const [was, is] = [before[key], after[key]];
    if (isSame(was, is)) return [];
    if (isLongText(was) && isLongText(is))
      return [{ weight: "small", words: `${tool}: writes "${key}" in other words` }];
    return [{ weight, words: `${tool}: "${key}" is ${show(is)} and not ${show(was)}` }];
  });
}

/** `"50"` and `50`, `"Dana "` and `"dana"`, an empty text and none: a tool takes them for the same. */
function isSame(a: unknown, b: unknown): boolean {
  return plain(a) === plain(b);
}

function plain(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    // A line break in an empty field is a real difference: people have lost records to it.
    if (value.trim() === "" && value !== "") return JSON.stringify(value);
    const text = value.replace(/\s+/gu, " ").trim().toLowerCase();
    return text !== "" && Number.isFinite(Number(text)) ? String(Number(text)) : text;
  }
  return typeof value === "object" ? stable(value) : String(value);
}

const isLongText = (value: unknown): value is string =>
  typeof value === "string" &&
  (value.length > LONG.characters || value.trim().split(/\s+/u).length >= LONG.words);

function show(value: unknown): string {
  if (value === undefined) return "missing";
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** The values that say what happens. A model writes its sentences differently each time, so they would only distract. */
function withArguments(steps: readonly Step[]): string {
  const values = Object.entries(steps[0]?.args ?? {}).filter(
    ([, value]) => !isLongText(value) && plain(value) !== ""
  );
  return values.length === 0
    ? ""
    : ` (${values.map(([key, value]) => `${key}: ${show(value)}`).join(", ")})`;
}
