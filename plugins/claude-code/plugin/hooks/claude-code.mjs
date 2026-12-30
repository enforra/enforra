/** What is special about Claude Code. enforra.mjs does the rest, for every program. */

export const NAME = "Claude"; // in Enforra, and when this plugin talks to you
export const KEY = "claude-code";
export const NOTES = process.env.CLAUDE_PLUGIN_DATA; // the folder Claude Code gives this plugin

/** What you entered under /plugin configure. */
export const setting = (name) => process.env[`CLAUDE_PLUGIN_OPTION_${name}`];
export const NO_KEY =
  "There is no API key yet. Run /plugin configure enforra-guard@enforra, or set ENFORRA_API_KEY.";
export const WRONG_KEY =
  "Enforra did not accept the API key. Run /plugin configure enforra-guard@enforra to change it.";

/** With these Claude talks to you or organises its own work. They change no file, run no command and reach nobody else. */
export const NOT_CHECKED = new Set([
  "AskUserQuestion",
  "CronDelete",
  "CronList",
  "EnterPlanMode",
  "ExitPlanMode",
  "ListAgents",
  "ReportFindings",
  "ScheduleWakeup",
  "SubagentHandback",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers"
]);

/** These change nothing. They go on when Enforra cannot be asked, and you can choose not to have them checked at all. */
export const READS = new Set([
  "Glob",
  "Grep",
  "ListMcpResourcesTool",
  "LSP",
  "Read",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "WebSearch"
]);

/** Their `command` can start a script. It is written for this shell. */
export const SHELLS = { Bash: "bash", Monitor: "bash", PowerShell: "powershell" };

/** Arguments that hold the text of your files, or long instructions. They stay here, also when "send" names them. */
export const PRIVATE_ARGUMENTS = {
  Agent: ["prompt"],
  CronCreate: ["prompt"],
  Edit: ["old_string", "new_string"],
  NotebookEdit: ["new_source"],
  Projects: ["content"],
  REPL: ["code"],
  SendMessage: ["message"],
  Task: ["prompt"],
  Workflow: ["script"],
  Write: ["content"]
};

/**
 * With these, Claude says in a few words what its own call is for, such as "Run the tests". They are sent as long as they
 * are short, because somebody who approves a command needs them. In every other tool, a description is a text.
 */
export const LABELS = {
  Agent: "description",
  Bash: "description",
  Monitor: "description",
  PowerShell: "description",
  Task: "description"
};

/**
 * The tools of Claude Code, in words Enforra understands. That way a rule about a kind of action, such as everything that
 * runs code, applies to them. Words that say something else than before stop a tool under protection, so change them with
 * care.
 */
export const TOOLS = {
  Agent: "Run a subagent that works on the code.",
  Bash: "Run a shell command in the code repository.",
  Edit: "Edit a file: replace one text by another.",
  Glob: "List file names that match a pattern.",
  Grep: "Read every file and list the lines that match a pattern.",
  LSP: "Read code: definitions, references and errors.",
  Monitor: "Run a shell command in the code repository and watch its output.",
  NotebookEdit: "Edit a notebook file.",
  PowerShell: "Run a shell command in the code repository.",
  Read: "Read a file.",
  Skill: "Run a skill: instructions and shell commands for the code.",
  WebFetch: "Fetch data from a web address.",
  WebSearch: "Search the web for data.",
  Workflow: "Run a script that starts subagents that work on the code.",
  Write: "Write a file, new or existing."
};

/** The call as Enforra gets it. */
export const callIn = ({ tool_name: tool, tool_input: input = {} }) => ({ tool, input });

/** Why the arguments of this call cannot be changed, or nothing when they can. */
export function cannotChange({ hook_event_name: event }) {
  return event === "PreSkillShellCommand"
    ? "a rule limits this command, and a command inside a skill cannot be changed."
    : undefined;
}

/** Claude Code reads the answer as JSON. No answer means that its own permission rules decide as they always do. */
export function tell({ refusal, changed, warning }) {
  const output = refusal
    ? { permissionDecision: "deny", permissionDecisionReason: refusal }
    : changed && {
        updatedInput: changed, // Claude Code checks its own rules against this
        additionalContext: "Enforra changed the arguments of this call to keep it within a rule."
      };
  if (!output && !warning) return;
  process.stdout.write(
    JSON.stringify({
      systemMessage: warning,
      hookSpecificOutput: output && { hookEventName: "PreToolUse", ...output }
    })
  );
}
