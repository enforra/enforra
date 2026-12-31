/** What is special about Codex. enforra.mjs does the rest, for every program. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const NAME = "Codex"; // in Enforra, and when this plugin talks to you
export const KEY = "codex";
/** The folder Codex gives this plugin. A hook that a company sets for everybody (requirements.toml) gets none. */
export const NOTES =
  process.env.PLUGIN_DATA ||
  join(process.env.CODEX_HOME || join(homedir(), ".codex"), "enforra-guard");

/** Plugins of Codex have no settings. They come from the environment, or from the file .env in the folder of Codex. */
export const setting = (name) => process.env[`ENFORRA_CODEX_${name}`];
export const NO_KEY =
  "There is no API key yet. Write ENFORRA_API_KEY=... into ~/.codex/.env and start Codex again.";
export const WRONG_KEY =
  "Enforra did not accept the API key. Change ENFORRA_API_KEY and start Codex again.";

/** With these Codex talks to you or organises its own work. They change no file, run no command and reach nobody else. */
export const NOT_CHECKED = new Set([
  "create_goal",
  "environment_info",
  "get_context_remaining",
  "get_goal",
  "list_agent_models",
  "list_available_plugins_to_install",
  "new_context",
  "request_user_input",
  "request_user_input_async",
  "send_message_to_user_async",
  "tool_search",
  "update_goal",
  "update_plan",
  "wait_for_environment",
  // Tools can belong to a group. Codex puts its name in front, without anything in between.
  ...inGroup("clock", "curr_time", "sleep"),
  ...inGroup("codex_settings", "list", "update"), // how long it thinks, how many subagents it has: only when you agree
  ...inGroup("message_user", "request_user_input_async", "send_message_to_user_async"),
  ...inGroup("multi_agent_v1", "close_agent", "resume_agent", "send_input", "wait_agent"),
  ...inGroup(
    "collaboration",
    "followup_task",
    "interrupt_agent",
    "list_agents",
    "post",
    "send_message",
    "stop_agent",
    "wait_agent"
  )
]);

/** These change nothing. They go on when Enforra cannot be asked, and you can choose not to have them checked at all. */
export const READS = new Set([
  "list_mcp_resource_templates",
  "list_mcp_resources",
  "read_mcp_resource",
  "view_image",
  ...inGroup("memories", "list", "read", "search"),
  ...inGroup("skills", "list", "read")
]);

/** Its `command` can start a script. It is written for this shell. */
export const SHELLS = { Bash: process.platform === "win32" ? "powershell" : "bash" };

/** Arguments that hold the text of your files, or long instructions. They stay here, also when "send" names them. */
export const PRIVATE_ARGUMENTS = { Agent: ["message", "items"], Edit: ["patch"] };

/** Codex does not say what its commands are for. */
export const LABELS = {};

/**
 * The tools of Codex, in words Enforra understands. That way a rule about a kind of action, such as everything that runs
 * code, applies to them. Words that say something else than before stop a tool under protection, so change them with care.
 */
export const TOOLS = {
  Agent: "Run a subagent that works on the code.",
  Bash: "Run a shell command in the code repository.",
  Edit: "Edit a file: write a new one, change it or take it away.",
  image_genimagegen: "Draw a picture and write it to a file.",
  memoriesadd_ad_hoc_note: "Write a note for later sessions to a file.",
  request_permissions: "Run commands with more permissions, when you agree.",
  request_plugin_install: "Set up a plugin that can run code, when you agree.",
  view_image: "Read a picture from a file.",
  webrun: "Search the web for data, or fetch data from a web address."
};

/**
 * The call as Enforra gets it. Codex hands over two tools that Claude Code has as well. They get the same names, so that
 * one rule covers both programs: apply_patch is "Edit" and spawn_agent is "Agent", as in the hooks of Codex itself.
 */
export function callIn(event) {
  const { tool_name: tool, tool_input: input = {} } = event;
  if (tool === "apply_patch") return edit(event);
  if (["spawn_agent", "multi_agent_v1spawn_agent", "collaborationspawn_agent"].includes(tool))
    return { tool: "Agent", input };
  return tool === "Bash" && typeof input.command === "string"
    ? shellCommand(input)
    : { tool, input };
}

/** Why the arguments of a call cannot be changed. Codex would run it with the old ones when it cannot read the answer. */
export function cannotChange(event, { constraints = [], constraint_changes: changes = [] }) {
  const limits = constraints
    .filter(({ field }) => changes.some((change) => change.field === field))
    .map(
      ({ field, max, maxItems }) =>
        `${field.replace(/^args\./u, "")} at most ${max ?? `${maxItems} items`}`
    );
  return `a rule sets a limit${limits.length > 0 ? `: ${limits.join(", ")}` : ""}. Make the call again within it.`;
}

/**
 * A refusal is exit code 2, with the reason on stderr. Codex reads JSON on stdout too, but not when the profile of your
 * shell has printed something before it. Then it takes everything for plain text, and the call would run.
 */
export function tell({ refusal, warning }) {
  if (refusal) {
    process.stderr.write([refusal, warning].filter(Boolean).join("\n"));
    process.exitCode = 2;
  } else if (warning) {
    process.stdout.write(JSON.stringify({ systemMessage: warning }));
  }
}

// Patches -------------------------------------------------------------------------------------------------------------

const PATCH_LINES = /^\*\*\* (?:Begin Patch|End Patch|End of File|Environment ID:.*)$/su;
const FILE_LINES = /^\*\*\* (?<does>Add File|Delete File|Update File|Move to): (?<path>.+)$/su;
const CHANGES = {
  "Add File": "add",
  "Delete File": "delete",
  "Update File": "update",
  "Move to": "add"
};
const CONTINUES = new Set(["Update File", "Move to"]); // after them, every line of the file begins with a sign
const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
/** `apply_patch '*** Begin Patch` ends with `*** End Patch' && ls`, and in $'...' with `*** End Patch\n'`. */
const ENDS_IN_QUOTES = /^\*\*\* End Patch\s*(?:\\+n)?\\*['"]/u;
/** `<<'EOF'`: a line that only says EOF ends everything before it. */
const STARTS_A_DOCUMENT = /<<(-?)[ \t]*(['"]?)(\w+)\2/u;

/** A patch can change several files. Enforra gets their names and what happens to each. The texts stay here. */
function edit({
  tool_input: { command: patch = "", ...more } = {},
  cwd,
  tool_target_is_remote: isRemote
}) {
  const files = readPatch(patch) ?? [];
  // On another computer, the folder of this one means nothing.
  const paths = files.map(({ path }) => (isRemote ? path : resolve(cwd ?? "", path)));
  const changes = files.map(({ does }, index) =>
    files[index + 1]?.does === "Move to" ? "move" : CHANGES[does]
  );
  return {
    tool: "Edit",
    input: { file_path: oneOrAll(paths), change: oneOrAll(changes), ...more, patch },
    texts: [withoutSigns(patch)],
    problem:
      paths.length === 0
        ? "it is not clear which files this patch changes, so the call did not run."
        : undefined
  };
}

/** All of a command: `apply_patch <<'EOF'` with a patch behind it, in this folder or in another one. */
const ONLY_A_PATCH = new RegExp(
  "^\\s*(?:cd[ \\t]+(?:[^\\s'\"`$\\\\&|;<>()]+|'[^'\\n]*'|\"[^\"`$\\\\\\n]*\")[ \\t]*&&[ \\t]*)?(?:apply_patch|applypatch)[ \\t]*" +
    "<<(?<quote>['\"]?)(?<word>\\w+)\\k<quote>[ \\t]*\\n(?<patch>[\\s\\S]*)\\n\\k<word>\\s*$",
  "u"
);

/**
 * A patch in a command. When it is all of the command, Codex applies it like the tool, and asks again about the files. With
 * anything else around it, the shell applies it, and no rule about a file would see that. So such a call stops under
 * protection. The texts of your files stay here either way. A command without a patch is sent as it is.
 */
function shellCommand(input) {
  const { command } = input;
  if (!command.includes(BEGIN) || !/\bapply_?patch\b/u.test(command))
    return { tool: "Bash", input };
  const { quote, word, patch } = ONLY_A_PATCH.exec(command)?.groups ?? {};
  // Without quotes, the shell looks for more commands in the patch. And it ends where the word stands first.
  const isClear =
    word &&
    (quote || !/[$`\\]/u.test(patch)) &&
    !patch.split("\n").includes(word) &&
    readPatch(patch);
  const { shown, texts } = withoutPatches(command);
  return {
    tool: "Bash",
    input: { ...input, command: shown },
    texts: [withoutSigns(texts)],
    problem: isClear
      ? undefined
      : "a patch has to stand alone, so the call did not run. " +
        "Use the tool apply_patch, or only apply_patch <<'EOF' with the patch and no other commands."
  };
}

/** The command without the texts in its patches, and these texts. What stands around a patch is still in the command. */
function withoutPatches(command) {
  const shown = [];
  const texts = [];
  let left = 0; // texts since the last line that is shown
  let isInside = false;
  let isUpdate = false;
  let isInQuotes = false;
  let document; // the word that ends it, and whether tabs may stand in front of that
  const endsIt = (line) =>
    document !== undefined &&
    (document.mayHaveTabs ? line.replace(/^\t+/u, "") : line) === document.word;
  const show = (...lines) => {
    if (left > 0) shown.push(`[${left} lines]`);
    left = 0;
    shown.push(...lines);
  };
  const keep = (text) => {
    texts.push(text);
    left += 1;
  };
  for (const line of command.split("\n")) {
    const begin = isInside ? -1 : line.indexOf(BEGIN);
    if (begin >= 0) {
      const end = begin + BEGIN.length;
      [isInside, isUpdate, isInQuotes] = [true, false, /['"]$/u.test(line.slice(0, begin))];
      show(line.slice(0, end));
      if (line.slice(end).trim() !== "") keep(line.slice(end)); // $'*** Begin Patch\n*** Add File: a\n+...'
    } else if (isInside) {
      const { said, does, path } = readLine(line, isUpdate);
      if (path) isUpdate = CONTINUES.has(does);
      if (said === END || (isInQuotes && ENDS_IN_QUOTES.test(said)) || endsIt(line))
        isInside = false;
      if (path || !isInside || PATCH_LINES.test(said)) show(line);
      else keep(line);
    } else {
      const [, tabs, , word] = STARTS_A_DOCUMENT.exec(line) ?? [];
      if (word) document = { word, mayHaveTabs: tabs === "-" };
      show(line);
    }
  }
  show();
  return { shown: shown.join("\n"), texts: texts.join("\n") };
}

/**
 * The files of a patch as Codex reads them, and what happens to each: { does, path }. Nothing when there is a line that it
 * does not know. It could be a new way to change a file.
 */
function readPatch(patch) {
  if (typeof patch !== "string") return undefined;
  const files = [];
  let isUpdate = false;
  for (const line of patch.split("\n")) {
    const { said, does, path } = readLine(line, isUpdate);
    if (path) {
      isUpdate = CONTINUES.has(does);
      files.push({ does, path });
    } else if (said.startsWith("***") && !PATCH_LINES.test(said)) return undefined;
  }
  return files;
}

/** In the texts of a changed file, a space at the start is a sign: " *** Delete File: a" is a line of that file. */
function readLine(line, isUpdate) {
  const said = trimmedEnd(isUpdate ? line : line.replace(/^[\s\u0085]+/u, ""));
  return { said, ...FILE_LINES.exec(said)?.groups };
}

/** Every line begins with a sign. With it, "+4111 1111 1111 1111" would look like a phone number. */
function withoutSigns(patch) {
  return typeof patch === "string" ? patch.replace(/^[ +-]/gmu, "") : (JSON.stringify(patch) ?? "");
}

/** Codex cuts one more character than trimEnd(): U+0085. */
function trimmedEnd(text) {
  let end = text.length;
  while (end > 0 && /[\s\u0085]/u.test(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function oneOrAll(values) {
  return values.length === 1 ? values[0] : values;
}

function inGroup(group, ...names) {
  return names.map((name) => group + name);
}
