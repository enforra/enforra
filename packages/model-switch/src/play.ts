import { startConversation, type Connection, type Refusal } from "./model.js";
import type { SavedRun, Step } from "./n8n.js";
import { sumOf, type Tokens } from "./tokens.js";
import { stable, type Json } from "./values.js";

export interface PlayedStep extends Step {
  /** No saved run has an answer of this tool to this question, so nobody can know what it would have said. */
  isUnanswered: boolean;
}

export interface Played {
  steps: PlayedStep[];
  answer: string;
  refusals: readonly Refusal[];
  /** The model did not come to an end. Says how. */
  cutOff?: string;
  /** Of all calls of the model together, if it has told them each time. */
  tokens?: Tokens;
}

const MOST_TURNS = 12;
/** What the model reads then. An action counts as done, and a question stays open. */
const DONE = JSON.stringify([{ ok: true }]);
const NO_ANSWER = JSON.stringify([{ error: "No answer is available for this" }]);

/**
 * Gives the saved question to a model once more. Its tool calls get saved answers, and nothing real happens.
 * `others`: more runs of the same workflow, which may know an answer that this one does not.
 */
export async function play(
  connection: Connection,
  run: SavedRun,
  model: string,
  others: readonly SavedRun[] = []
): Promise<Played> {
  const { system, talk, tools, settings, usesResponses } = run;
  const conversation = startConversation(connection, {
    model,
    system,
    talk,
    tools,
    settings,
    usesResponses
  });
  const answers = new SavedAnswers(run, others);
  const readers = new Set(tools.filter(({ isReading }) => isReading).map(({ name }) => name));
  const steps: PlayedStep[] = [];
  const used: Array<Tokens | undefined> = [];
  const end = (answer: string, cutOff?: string): Played => {
    const tokens = sumOf(used);
    return {
      steps,
      answer,
      refusals: conversation.refusals,
      ...(cutOff !== undefined && { cutOff }),
      ...(tokens && { tokens })
    };
  };
  let results: Array<{ id: string; answer: string }> = [];
  for (let turn = 0; turn < MOST_TURNS; turn += 1) {
    const { calls, text, brokenOff, tokens } = await conversation.next(results);
    used.push(tokens);
    if (brokenOff !== undefined) return end(text, `breaks off, because ${brokenOff}`);
    if (calls.length === 0) return end(text);
    results = calls.map(({ id, tool, args }) => {
      const given = answers.take(tool, args, readers.has(tool));
      steps.push({ tool, args, ...given });
      return { id, answer: given.answer };
    });
  }
  return end("", "does not come to an end");
}

/** The answers of the tools in all saved runs. The ones of the same run come first. */
export class SavedAnswers {
  private readonly answers = new Map<string, string>();
  private readonly left = new Map<string, string[]>();

  constructor(run: SavedRun, others: readonly SavedRun[]) {
    for (const { tool, args, answer } of run.steps) {
      const question = questionOf(tool, args);
      this.left.set(question, [...(this.left.get(question) ?? []), answer]);
    }
    for (const { workflow, steps } of [run, ...others]) {
      if (workflow !== run.workflow) continue;
      for (const { tool, args, answer } of steps) {
        const question = questionOf(tool, args);
        if (!this.answers.has(question)) this.answers.set(question, answer);
      }
    }
  }

  take(tool: string, args: Json, isReading: boolean): Pick<PlayedStep, "answer" | "isUnanswered"> {
    const question = questionOf(tool, args);
    const answer = this.left.get(question)?.shift() ?? this.answers.get(question);
    if (answer !== undefined) return { answer, isUnanswered: false };
    return isReading
      ? { answer: NO_ANSWER, isUnanswered: true }
      : { answer: DONE, isUnanswered: false };
  }
}

const questionOf = (tool: string, args: Json): string => `${tool} ${stable(args)}`;
