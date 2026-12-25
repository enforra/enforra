/**
 * Asks Enforra about every tool call of Claude Code before it runs.
 *
 * Claude Code starts this file for each event and hands the event over as JSON on stdin. The answer is JSON on stdout,
 * or nothing. It never says "allow": when Enforra allows a call, this file stays silent and the permission rules of
 * Claude Code decide as they always do.
 *
 * One file without dependencies, so that you can read everything that runs on your computer. Needs Node.js 20.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

const VERSION = "0.1.0";
const POLL_MS = 2_000;
const MAX_BODY_BYTES = 128 * 1024; // the most Enforra reads in one request
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// What you entered under /plugin configure. The key and the address can also come from the environment. The variables
// ENFORRA_AGENT_KEY and ENFORRA_AGENT_ENVIRONMENT are left alone: they name the agent you build, not Claude Code.
const option = (name, otherwise = "") =>
  (process.env[`CLAUDE_PLUGIN_OPTION_${name}`] || otherwise).trim();
const API_KEY = option("API_KEY", process.env.ENFORRA_API_KEY);
const API_BASE = withoutSlash(
  option("API_BASE", process.env.ENFORRA_API_BASE || "https://api.enforra.com")
);
const AGENT_KEY = option("AGENT_KEY", "claude-code");
const ENVIRONMENT = option("ENVIRONMENT", "development");
const CHECK_READS = option("CHECK_READS", "true") !== "false";
const APPROVAL_MINUTES = Math.min(Math.max(Number(option("APPROVAL_MINUTES", "5")) || 0, 0), 60);
const NOTES = process.env.CLAUDE_PLUGIN_DATA; // the folder Claude Code gives this plugin

/** With these Claude talks to you or organises its own work. They change no file, run no command and reach nobody else. */
const NOT_CHECKED = new Set([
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
const READS = new Set([
  "Glob",
  "Grep",
  "ListMcpResourcesTool",
  "LSP",
  "Read",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "WebSearch"
]);

/** Arguments that hold the text of your files, or long instructions. Enforra gets a fingerprint instead. */
const PRIVATE_ARGUMENTS = {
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

/** The argument that says best what a call is about. Enforra shows it in its lists and to the person who approves. */
const TARGET_ARGUMENTS = [
  "command",
  "file_path",
  "notebook_path",
  "url",
  "query",
  "pattern",
  "skill",
  "description"
];

/**
 * The tools of Claude Code, in words Enforra understands. That way a rule about a kind of action, such as everything that
 * runs code, applies to them. Words that say something else than before stop a tool under protection, so change them with
 * care.
 */
const TOOLS = {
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

/** Enforra did not give a usable answer. The message says why. */
class NoAnswer extends Error {}

try {
  const answer = await handle(await json(process.stdin));
  if (answer) process.stdout.write(JSON.stringify(answer));
} catch (problem) {
  // Exit code 2 stops the call. Any other one would let it through.
  process.stderr.write(
    `Blocked by Enforra: the check itself failed (${oneLine(problem?.message)}).`
  );
  process.exitCode = 2;
}

// The events ----------------------------------------------------------------------------------------------------------

function handle(event) {
  switch (event.hook_event_name) {
    case "PreToolUse":
    case "PreSkillShellCommand": // a command that runs while a skill loads
      return isChecked(event.tool_name) ? check(event) : undefined;
    // The rest only tells Enforra something. It never stops or disturbs anything.
    case "PostToolUse":
      return report(event, "executed").catch(() => undefined);
    case "PostToolUseFailure":
      return report(event, "failed").catch(() => undefined);
    case "SessionStart": // in the background, nobody waits for it
      return Promise.allSettled([introduceNewTools("Bash"), forgetOldNotes()]).then(
        () => undefined
      );
    default:
      return undefined;
  }
}

function isChecked(tool) {
  return !NOT_CHECKED.has(tool) && (CHECK_READS || !READS.has(tool));
}

/** Returns nothing when Claude Code may go on as usual. */
async function check(event) {
  const { tool_name: tool, tool_input: input = {} } = event;
  const sent = argumentsForEnforra(tool, input);
  let decision;
  let effective;
  try {
    await introduceNewTools(tool, event.mcp_server?.name);
    decision = await ask("POST", "/v1/decide", {
      agent_key: AGENT_KEY,
      tool_name: toolId(tool),
      args_summary: sent,
      context: contextOf(event)
    });
    effective = record(decision.effective_args ?? sent);
  } catch (problem) {
    if (!(problem instanceof NoAnswer)) throw problem;
    return READS.has(tool)
      ? { systemMessage: `Enforra did not check this call of ${tool}. ${problem.message}` }
      : deny(`no decision, so the call did not run. ${problem.message}`);
  }

  const { runtime_event_id: eventId, approval_binding_digest: binding } = decision;
  if (decision.should_execute !== true) {
    if (decision.decision !== "require_approval" || !eventId || !binding) {
      return deny(decision.reason || "a rule does not allow this action.");
    }
    const refusal = await waitForApproval(eventId, binding);
    if (refusal) return deny(refusal);
    await rememberCall(event.tool_use_id, { eventId, binding });
  }

  // Claude Code does not show you what a hook says while a subagent works. The next call of the main conversation tells you.
  if (wasNotChecked(decision) && !event.agent_id && (await isFirstInSession(event.session_id))) {
    return {
      systemMessage:
        "Enforra: the actions of this month are used up. This project only watches, so Claude goes on, but " +
        "Enforra neither checks nor records its calls until there are new actions."
    };
  }
  if (isDeepStrictEqual(effective, sent)) return undefined;
  if (event.hook_event_name === "PreSkillShellCommand") {
    return deny("a rule limits this command, and a command inside a skill cannot be changed.");
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: inputForClaude(tool, input, effective), // Claude Code checks its own rules against this
      additionalContext: "Enforra changed the arguments of this call to keep it within a rule."
    }
  };
}

/**
 * With no actions left, a project that only watches lets every call run. Only a checked call gets an event. The quota
 * warning alone is no sign of it: that comes already when most of the month is used.
 */
function wasNotChecked(decision) {
  return (
    decision.quota_warning === true &&
    !decision.runtime_event_id &&
    decision.should_execute === true
  );
}

/** Returns why the call must not run, or nothing once a person approved it and the approval is used up. */
async function waitForApproval(eventId, binding) {
  const deadline = performance.now() + APPROVAL_MINUTES * 60_000;
  const path = `/v1/decide/${encodeURIComponent(eventId)}`;
  try {
    for (;;) {
      const status = await ask("GET", `${path}/status`).catch((problem) => {
        if (problem instanceof NoAnswer && performance.now() < deadline) return {}; // asked again until the time is up
        throw problem;
      });
      if (status.approved === true) {
        if (status.approval_binding_digest !== binding)
          return "the approval belongs to another action.";
        break;
      }
      if (status.approval_status === "expired")
        return "the request for approval expired before anyone answered.";
      if ([status.status, status.approval_status].includes("rejected"))
        return "a reviewer rejected this action.";
      if (performance.now() >= deadline)
        return `nobody approved this action within ${APPROVAL_MINUTES} minutes.`;
      await sleep(POLL_MS);
    }
    const claim = await ask("POST", `${path}/claim`, { approval_binding_digest: binding });
    return claim.claimed === true ? undefined : "the approval could not be used.";
  } catch (problem) {
    if (!(problem instanceof NoAnswer)) throw problem;
    return `the approval could not be used. ${problem.message}`;
  }
}

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Blocked by Enforra: ${oneLine(reason)}`
    }
  };
}

/** Tells Enforra how an approved call went. Never what it returned. */
async function report(event, status) {
  const file = callFile(event.tool_use_id);
  const call = await readJson(file);
  if (!call) return; // most calls need no approval
  await rm(file, { force: true });
  await ask("POST", `/v1/decide/${encodeURIComponent(call.eventId)}/result`, {
    status,
    approval_binding_digest: call.binding,
    error_message:
      status === "failed" ? (/^Exit code \d+/u.exec(event.error)?.[0] ?? "ToolError") : undefined
  });
}

// What Enforra gets to know -------------------------------------------------------------------------------------------

function argumentsForEnforra(tool, input) {
  const sent = { ...input };
  for (const name of PRIVATE_ARGUMENTS[tool] ?? []) {
    if (typeof input[name] === "string") sent[name] = fingerprint(input[name]);
  }
  const target = TARGET_ARGUMENTS.map((name) => input[name]).find(
    (value) => value && typeof value === "string"
  );
  return target ? { ...sent, targetSummary: target.slice(0, 500) } : sent;
}

/** The other way round: the arguments Enforra sent back, with your texts in their places again. */
function inputForClaude(tool, input, { targetSummary, ...changed }) {
  for (const name of PRIVATE_ARGUMENTS[tool] ?? []) {
    if (name in input) changed[name] = input[name];
  }
  return changed;
}

/** Lets a reviewer and Enforra tell two texts apart. Nobody can guess the text from it without the API key. */
function fingerprint(text) {
  return `[hidden: ${text.length} characters, fingerprint ${keyedHash(text)}]`;
}

function contextOf(event) {
  const [, server, ...toolOfServer] = event.tool_name.startsWith("mcp__")
    ? event.tool_name.split("__")
    : [];
  const serverName = (event.mcp_server?.name ?? server)?.slice(0, 256);
  return {
    environment: ENVIRONMENT.slice(0, 256),
    workflow_run_id: event.session_id,
    working_directory: event.cwd,
    permission_mode: event.permission_mode,
    subagent: event.agent_type,
    skill: event.command_name,
    mcp_server_key: serverName,
    mcp_server_name: serverName,
    mcp_tool: server && toolOfServer.join("__").slice(0, 256),
    enforra_guard: { version: 1, placement: "execution_boundary" }
  };
}

/** The name of a tool in the characters Enforra accepts. */
function toolId(name) {
  const cleaned = name.replace(/[^A-Za-z0-9._:-]/gu, "_");
  return cleaned.length <= 128 ? cleaned : `${cleaned.slice(0, 111)}-${shortHash(cleaned)}`;
}

/** Tells Enforra about a tool before its first check. When that fails, the check simply goes on. */
async function introduceNewTools(tool, mcpServer) {
  const { since, names } = await introducedTools();
  if (names.includes(tool) || !API_KEY) return;
  // Claude Code does not tell a hook what an MCP tool is for. The names of the tool and its server have to do.
  const tools = tool in TOOLS ? TOOLS : { [tool]: undefined };
  try {
    await ask(
      "POST",
      "/v1/agent-capabilities/register",
      {
        agent: { key: AGENT_KEY, name: AGENT_KEY, environment: ENVIRONMENT.slice(0, 64) },
        source: "sdk",
        tools: Object.entries(tools).map(([name, description]) => ({
          name: toolId(name),
          display_name: name.slice(0, 128),
          description,
          system: (mcpServer ?? "Claude").slice(0, 128),
          environment: ENVIRONMENT.slice(0, 64)
        }))
      },
      5_000
    );
    await writeJson(toolsFile(), { since, names: [...new Set([...names, ...Object.keys(tools)])] });
  } catch {
    // Tried again with the next call. Until then a rule about a kind of action may miss this tool.
  }
}

/** One request. Throws NoAnswer with one readable line for everything that is not a JSON object. */
async function ask(method, path, body, timeoutMs = 10_000) {
  if (!API_KEY) {
    throw new NoAnswer(
      "There is no API key yet. Run /plugin configure enforra-guard@enforra, or set ENFORRA_API_KEY."
    );
  }
  const text = body && JSON.stringify(body);
  if (text && Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw new NoAnswer("The arguments are too large to check, Enforra reads up to 128 KB.");
  }
  let response;
  let answer;
  try {
    response = await fetch(API_BASE + path, {
      method,
      body: text,
      redirect: "manual", // a redirect would carry the API key to another address
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "user-agent": `enforra-guard-claude-code/${VERSION}`,
        "x-enforra-constraint-version": "1"
      }
    });
    answer = await response.text();
  } catch (problem) {
    throw new NoAnswer(
      problem.name === "TimeoutError"
        ? `Enforra did not answer within ${timeoutMs / 1000} seconds.`
        : `Enforra could not be reached at ${API_BASE} (${oneLine(problem.cause?.code ?? problem.message)}).`
    );
  }
  if (response.status === 401) {
    throw new NoAnswer(
      "Enforra did not accept the API key. Run /plugin configure enforra-guard@enforra to change it."
    );
  }
  if (response.status >= 300 && response.status < 400) {
    throw new NoAnswer(
      `The address ${API_BASE} leads somewhere else. Check the address of Enforra.`
    );
  }
  let data;
  try {
    data = JSON.parse(answer);
  } catch {
    // Said below.
  }
  if (!response.ok)
    throw new NoAnswer(
      `Enforra answered ${response.status}: ${oneLine(data?.detail ?? response.statusText)}`
    );
  return record(data);
}

function record(value) {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  throw new NoAnswer("Enforra sent an answer that could not be read.");
}

// Notes from one event to the next ------------------------------------------------------------------------------------

/** The tools Enforra knows. Forgotten after a day, in case somebody removed them in Enforra. */
async function introducedTools() {
  const noted = await readJson(toolsFile());
  return noted && Date.now() - noted.since < ONE_DAY_MS ? noted : { since: Date.now(), names: [] };
}

/** One list for each combination of address, key, agent and environment. */
function toolsFile() {
  return join(NOTES, `tools-${keyedHash(JSON.stringify([API_BASE, AGENT_KEY, ENVIRONMENT]))}.json`);
}

/** An approved call is reported after it ran, by another process. This is what that one needs. */
function callFile(toolUseId) {
  return join(NOTES, "calls", `${shortHash(toolUseId)}.json`);
}

async function rememberCall(toolUseId, call) {
  await writeJson(callFile(toolUseId), call).catch(() => undefined); // without it only the report is missing
}

/** Several calls run at once. Only one of them can create the file, and that one tells you. */
async function isFirstInSession(sessionId) {
  const file = join(NOTES, "sessions", shortHash(String(sessionId)));
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (problem) {
    return problem.code !== "EEXIST"; // rather twice than never
  }
}

/** Approved calls that never ran, for example because you said no to Claude Code, and sessions of other days. */
async function forgetOldNotes() {
  for (const folder of ["calls", "sessions"]) {
    for (const name of await readdir(join(NOTES, folder)).catch(() => [])) {
      const file = join(NOTES, folder, name);
      if (Date.now() - (await stat(file)).mtimeMs > ONE_DAY_MS) await rm(file, { force: true });
    }
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Written to the side first: several calls run at once, and none may read half a file. */
async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${file}.${process.pid}`, file);
}

// ---------------------------------------------------------------------------------------------------------------------

function shortHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Different for each API key, and without the key nobody can tell what it was made of. */
function keyedHash(text) {
  return createHmac("sha256", API_KEY).update(text).digest("hex").slice(0, 16);
}

function withoutSlash(address) {
  let end = address.length;
  while (address[end - 1] === "/") end -= 1;
  return address.slice(0, end);
}

function oneLine(text) {
  return String(text).replace(/\s+/gu, " ").trim().slice(0, 500);
}
