import { verdictOf, type Checked, type Finding, type Verdict } from "./check.js";
import type { PlayedStep } from "./play.js";
import type { Skipped, Step } from "./n8n.js";
import { averageOf, type Tokens } from "./tokens.js";

export interface Report {
  to: string;
  from?: string;
  checked: readonly Checked[];
  skipped: readonly Skipped[];
}

const TITLES: Readonly<Record<Verdict, string>> = {
  different: "DIFFERENT",
  unsure: "UNSURE",
  stops: "STOPS",
  unknown: "NOT CHECKED",
  small: "small",
  same: "same"
};
const ORDER: readonly Verdict[] = ["stops", "different", "unsure", "unknown", "small", "same"];
const SITE = "https://github.com/enforra/enforra/tree/main/packages/model-switch";

const questionOf = ({ run }: Checked): string => {
  const text = (run.talk.at(-1)?.content ?? "").replace(/\s+/gu, " ").trim();
  return text.length > 90 ? `${text.slice(0, 87)}...` : text;
};
const oldModelOf = ({ checked }: Report): string =>
  [...new Set(checked.map(({ run }) => run.model).filter(Boolean))].join(", ") || "the old model";
const sorted = (checked: readonly Checked[]): Checked[] =>
  [...checked].sort((a, b) => ORDER.indexOf(verdictOf(a)) - ORDER.indexOf(verdictOf(b)));
const count = (checked: readonly Checked[], ...verdicts: Verdict[]): number =>
  checked.filter((one) => verdicts.includes(verdictOf(one))).length;
const runs = (number: number): string => (number === 1 ? "1 run" : `${number} runs`);

export function summaryOf(report: Report): string {
  const { checked, to } = report;
  const [changed, stops, unsure, unknown] = [
    count(checked, "different"),
    count(checked, "stops"),
    count(checked, "unsure"),
    count(checked, "unknown")
  ];
  const fine = count(checked, "same", "small");
  const parts = [
    `${fine} of ${runs(checked.length)} ${fine === 1 ? "does" : "do"} the same with ${to}.`,
    ...(changed > 0
      ? [
          `${changed} ${changed === 1 ? "does" : "do"} something else. Look at ${changed === 1 ? "it" : "them"} before you switch.`
        ]
      : []),
    ...(stops > 0
      ? [
          `${stops} would end with an error, because ${to} does not take a setting of your model box.`
        ]
      : []),
    ...(unsure > 0
      ? [
          `${unsure} cannot be judged: ${to} has looked up something that no saved run has an answer to.`
        ]
      : []),
    ...(unknown > 0 ? [`${unknown} could not be checked.`] : [])
  ];
  return parts.join(" ");
}

/** Nothing when one of the two numbers is missing. Both are about the same runs, so those that failed do not count. */
function tokensOf(report: Report): string[] {
  const played = report.checked.filter(({ error }) => error === undefined);
  const old = averageOf(played.map(({ run }) => run.tokens));
  const now = averageOf(played.map(({ tokens }) => tokens));
  if (!old || !now) return [];
  const inWords = (model: string, tokens: Tokens): string =>
    `${model} ${Math.round(tokens.in)} in and ${Math.round(tokens.out)} out`;
  return [
    `Tokens for each run, on average: ${inWords(oldModelOf(report), old)}, ${inWords(report.to, now)}.`
  ];
}

const often = ({ times }: Finding, tries: number): string =>
  tries === 1 ? "" : ` (${times} of ${tries} tries)`;
const alsoOld = ({ isOldToo }: Finding): string =>
  isOldToo ? ", and the old model does that too when asked again" : "";

/** Keep file order. Provider messages can echo input and internal finding IDs contain tool arguments. */
export function asJson({ to, checked, skipped }: Report): string {
  return JSON.stringify({
    to,
    runs: checked.map((one) => ({
      id: one.run.id,
      workflow: one.run.workflow,
      verdict: verdictOf(one),
      findings: one.findings.map(({ words, weight, times, isOldToo }) => ({
        words,
        weight,
        times,
        isOldToo
      })),
      refusals: one.refusals.map(({ setting }) => ({ setting }))
    })),
    skipped: skipped.map(({ id, why }) => ({ id, why }))
  });
}

/** No colors and no links: it also goes into the log of a build. Everything from a run is written in one line. */
export function asText(report: Report): string {
  const lines = [`${oldModelOf(report)} -> ${report.to}`, ""];
  for (const one of sorted(report.checked)) {
    lines.push(`${TITLES[verdictOf(one)].padEnd(12)}${inOneLine(questionOf(one))}`);
    for (const { setting, message } of one.refusals)
      lines.push(`${" ".repeat(12)}- ${setting} is refused: ${inOneLine(message)}`);
    for (const finding of one.findings)
      lines.push(
        `${" ".repeat(12)}- ${inOneLine(finding.words)}${often(finding, one.tries)}${alsoOld(finding)}`
      );
    if (one.error !== undefined) lines.push(`${" ".repeat(12)}- ${inOneLine(one.error)}`);
  }
  lines.push("", summaryOf(report), ...tokensOf(report));
  const why = new Map<string, number>();
  for (const { why: reason } of report.skipped) why.set(reason, (why.get(reason) ?? 0) + 1);
  for (const [reason, number] of why) lines.push(`Left out: ${runs(number)}, because ${reason}.`);
  return lines.join("\n");
}

const inOneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
const escape = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** One file without scripts and without anything from the internet, so it can be sent to a client. */
export function asHtml(report: Report): string {
  const { checked, to } = report;
  const cards = sorted(checked)
    .map((one) => card(one, to))
    .join("\n");
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(oldModelOf(report))} to ${escape(to)}: what your agent does differently</title>
<style>
:root{
  color-scheme:light;
  --page:#f6f5f0;--card:#fff;--border:#d5dad1;--code:#f3f5f2;
  --text:#16211e;--secondary:#43514b;--quiet:#53625b;--link:#0d6b5d;
  --mark:#dfe9e4;--danger:#b53726;--danger-text:#fff;--warning:#f0c26b;--warning-text:#16211e
}
@media screen and (prefers-color-scheme: dark){
  :root{
    color-scheme:dark;
    --page:#101815;--card:#1b2823;--border:#3c5047;--code:#121c18;
    --text:#eef6f1;--secondary:#cbd9d1;--quiet:#aec2b7;--link:#79deca;
    --mark:#354b41;--danger:#ff9684;--danger-text:#39110a;--warning:#f6cc79;--warning-text:#322204
  }
}
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:var(--page);color:var(--text)}
main{max-width:920px;margin:0 auto;padding:40px 20px 60px}
h1{font-size:30px;line-height:1.15;letter-spacing:-.02em;margin:0 0 10px}
header p{font-size:18px;margin:0 0 26px;color:var(--secondary)}
section{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:18px 20px;margin:0 0 14px}
section h2{font-size:17px;margin:0 0 2px;overflow-wrap:anywhere}
b.mark{display:inline-block;border-radius:20px;padding:3px 11px;font-size:13px;margin-bottom:8px;background:var(--mark)}
.different b.mark,.stops b.mark{background:var(--danger);color:var(--danger-text)}
.unknown b.mark,.unsure b.mark{background:var(--warning);color:var(--warning-text)}
ul{margin:10px 0 0;padding-left:20px}li{overflow-wrap:anywhere}li.quiet{color:var(--quiet)}
.both{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:14px;font-size:14px}
.both h3{font-size:13px;margin:0 0 6px;color:var(--quiet)}
code{display:block;font:13px/1.45 ui-monospace,Menlo,monospace;background:var(--code);border-radius:7px;padding:7px 9px;margin:0 0 6px;overflow-wrap:anywhere;white-space:pre-wrap}
.said{margin:8px 0 0;color:var(--secondary);overflow-wrap:anywhere}
footer{margin-top:30px;color:var(--quiet);font-size:14px}a{color:var(--link)}
@media(max-width:620px){.both{grid-template-columns:1fr}}
</style>
<main>
<header><h1>What your agent does differently with ${escape(to)}</h1><p>${[summaryOf(report), ...tokensOf(report)].map(escape).join("<br>")}</p></header>
${cards}
<footer>Saved runs of ${escape(oldModelOf(report))}, played again with ${escape(to)}. No real tool was called: each tool gave the answer that was saved in n8n. Made with <a href="${SITE}">model-switch</a>, free and open source, by Enforra.</footer>
</main>
</html>
`;
}

function card(one: Checked, to: string): string {
  const verdict = verdictOf(one);
  const items = [
    ...one.refusals.map(
      ({ setting, message }) =>
        `<li><strong>${escape(setting)}</strong> is refused: ${escape(message)}</li>`
    ),
    ...one.findings.map(
      (finding) =>
        `<li${finding.weight === "small" || finding.isOldToo ? ' class="quiet"' : ""}>${escape(finding.words)}${often(finding, one.tries)}${alsoOld(finding)}</li>`
    ),
    ...(one.error === undefined ? [] : [`<li>${escape(one.error)}</li>`])
  ];
  const both =
    (verdict === "different" || verdict === "unsure") && one.example
      ? `<div class="both"><div><h3>${escape(one.run.model || "Saved")}, as it happened</h3>${stepsOf(one.run.steps)}${said(one.run.answer)}</div><div><h3>${escape(to)}</h3>${stepsOf(one.example.steps)}${said(one.example.answer)}</div></div>`
      : "";
  return `<section class="${verdict}"><b class="mark">${TITLES[verdict]}</b><h2>${escape(questionOf(one))}</h2>${items.length > 0 ? `<ul>${items.join("")}</ul>` : ""}${both}</section>`;
}

function stepsOf(steps: ReadonlyArray<Step | PlayedStep>): string {
  if (steps.length === 0) return "<code>no tool, only an answer</code>";
  return steps
    .map(({ tool, args }) => `<code>${escape(tool)}(${escape(JSON.stringify(args))})</code>`)
    .join("");
}

/** What an agent says can differ from what it does: "I hand this to a person", and no person ever hears of it. */
const said = (answer: string): string =>
  answer
    ? `<p class="said">“${escape(answer.length > 400 ? `${answer.slice(0, 397)}...` : answer)}”</p>`
    : "";
