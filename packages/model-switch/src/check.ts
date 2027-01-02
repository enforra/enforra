import { compare, type Difference } from "./compare.js";
import { ModelError, type Connection, type Refusal } from "./model.js";
import type { SavedRun } from "./n8n.js";
import { play, type Played } from "./play.js";
import { averageOf, type Tokens } from "./tokens.js";

export interface Finding extends Difference {
  /** In how many of the tries it came up. */
  times: number;
  /** The old model does it as well when it is asked again, so the change of the model is not the reason. */
  isOldToo: boolean;
}

export interface Checked {
  run: SavedRun;
  tries: number;
  findings: Finding[];
  refusals: Refusal[];
  /** In every try that came out differently, a question to a tool stayed without an answer. */
  isUnsure: boolean;
  /** No comparison was possible. */
  error?: string;
  example?: Played;
  /** What the new model has used for this run, on average of the tries. */
  tokens?: Tokens;
}

/** `unsure`: the new model has asked a tool something that no saved run has an answer to. What it did then says little. */
export type Verdict = "same" | "small" | "different" | "unsure" | "stops" | "unknown";

/** A refused setting ends the agent with an error in n8n, whatever it would have done. */
export function verdictOf({ error, refusals, findings, isUnsure }: Checked): Verdict {
  if (error !== undefined) return "unknown";
  if (refusals.length > 0) return "stops";
  const news = findings.filter(({ isOldToo }) => !isOldToo);
  if (news.some(({ weight }) => weight === "action")) return isUnsure ? "unsure" : "different";
  return news.length > 0 ? "small" : "same";
}

export interface Options {
  to: string;
  /** Also ask the old model again, to see what varies anyway. */
  from?: string;
  /** Where the old model answers, when that is not where the new one does. */
  fromConnection?: Connection;
  tries: number;
  atOnce?: number;
  onDone?: (done: number, all: number) => void;
}

export async function check(
  connection: Connection,
  runs: readonly SavedRun[],
  options: Options
): Promise<Checked[]> {
  const { to, from, fromConnection, tries, atOnce = 4, onDone } = options;
  const results: Checked[] = [];
  let next = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, runs.length) }, async () => {
      for (let index = next; index < runs.length; index = next) {
        next += 1;
        const run = runs[index];
        if (!run) return;
        results[index] = await checkOne(connection, run, runs, {
          to,
          tries,
          ...(from !== undefined && { from }),
          ...(fromConnection && { fromConnection })
        });
        done += 1;
        onDone?.(done, runs.length);
      }
    })
  );
  return results;
}

async function checkOne(
  connection: Connection,
  run: SavedRun,
  others: readonly SavedRun[],
  { to, from, fromConnection = connection, tries }: Options
): Promise<Checked> {
  try {
    const played = await playTimes(connection, run, others, to, tries);
    const old = from === undefined ? [] : await playTimes(fromConnection, run, others, from, tries);
    const ofOld = new Set(old.flatMap((one) => differences(run, one).map(({ id }) => id)));
    const found = new Map<string, Finding>();
    for (const one of played) {
      for (const difference of differences(run, one)) {
        const known = found.get(difference.id);
        if (known) known.times += 1;
        else
          found.set(difference.id, {
            ...difference,
            times: 1,
            isOldToo: ofOld.has(difference.id)
          });
      }
    }
    const refusals = new Map(
      played.flatMap((one) => one.refusals.map((refusal) => [refusal.setting, refusal] as const))
    );
    const otherwise = played.filter((one) =>
      differences(run, one).some(({ weight }) => weight === "action")
    );
    const isOpen = (one: Played): boolean => one.steps.some(({ isUnanswered }) => isUnanswered);
    const telling = otherwise.find((one) => !isOpen(one)) ?? otherwise[0] ?? played[0];
    const tokens = averageOf(played.map((one) => one.tokens));
    return {
      run,
      tries,
      findings: [...found.values()].sort(
        (a, b) => Number(a.weight === "small") - Number(b.weight === "small") || b.times - a.times
      ),
      refusals: [...refusals.values()],
      isUnsure: otherwise.length > 0 && otherwise.every(isOpen),
      ...(telling && { example: telling }),
      ...(tokens && { tokens })
    };
  } catch (error) {
    if (!(error instanceof ModelError)) throw error;
    return { run, tries, findings: [], refusals: [], isUnsure: false, error: error.message };
  }
}

/** One after the other, so that a model with a low limit keeps up. */
async function playTimes(
  connection: Connection,
  run: SavedRun,
  others: readonly SavedRun[],
  model: string,
  tries: number
): Promise<Played[]> {
  const played: Played[] = [];
  for (let count = 0; count < tries; count += 1)
    played.push(await play(connection, run, model, others));
  return played;
}

function differences(run: SavedRun, played: Played): Difference[] {
  const found = compare(run.steps, played.steps, run.tools);
  const { cutOff } = played;
  return cutOff === undefined ? found : [{ weight: "action", id: cutOff, words: cutOff }, ...found];
}
