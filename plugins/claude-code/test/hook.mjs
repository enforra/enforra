/** Starts the hook as Claude Code starts it, and says what came out. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOW, FakeEnforra } from "./fake-enforra.mjs";

const HOOK = fileURLToPath(new URL("../plugin/hooks/enforra.mjs", import.meta.url));
export const API_KEY = "enf_cloud_test_0123456789abcdef";

// https://code.claude.com/docs/en/hooks
const COMMON = {
  session_id: "abc123",
  prompt_id: "550e8400-e29b-41d4-a716-446655440000",
  transcript_path: "/home/user/.claude/projects/x/transcript.jsonl",
  cwd: "/home/user/my-project",
  permission_mode: "default"
};
export const BASH = {
  command: "npm test",
  description: "Run test suite",
  timeout: 120000,
  run_in_background: false
};

export const before = (tool_name = "Bash", tool_input = BASH, more = {}) => ({
  ...COMMON,
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input,
  tool_use_id: "toolu_01ABC123",
  ...more
});
export const after = (more = {}) => ({
  ...COMMON,
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_input: BASH,
  tool_use_id: "toolu_01ABC123",
  tool_response: { stdout: "PRIVATE RESULT", stderr: "", interrupted: false, isImage: false },
  duration_ms: 12,
  ...more
});
export const failed = (error) =>
  after({
    hook_event_name: "PostToolUseFailure",
    tool_response: undefined,
    error,
    is_interrupt: false
  });
export const inSkill = (command) =>
  before(
    "Bash",
    { command },
    {
      hook_event_name: "PreSkillShellCommand",
      command_name: "pr-summary",
      command_source: "projectSettings",
      invoked_by: "user"
    }
  );
export const START = {
  ...COMMON,
  hook_event_name: "SessionStart",
  source: "startup",
  model: "claude-opus-5"
};

/** A stand-in for Enforra, a folder for the plugin, and hook(event) to start the script. */
export async function setUp(t, rule = ALLOW) {
  const enforra = await new FakeEnforra().start();
  enforra.rule = rule;
  const data = await mkdtemp(join(tmpdir(), "enforra-guard-"));
  t.after(async () => {
    enforra.stop();
    await rm(data, { recursive: true, force: true });
  });
  const hook = (event, options = {}) =>
    start(event, {
      PATH: process.env.PATH,
      CLAUDE_PLUGIN_DATA: data,
      CLAUDE_PLUGIN_OPTION_API_KEY: API_KEY,
      CLAUDE_PLUGIN_OPTION_API_BASE: enforra.url,
      ...options
    });
  return { enforra, data, hook };
}

async function start(event, env) {
  const child = spawn(process.execPath, [HOOK], { env, stdio: "pipe" });
  child.stdin.end(typeof event === "string" ? event : JSON.stringify(event));
  const [out, err, code] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise((resolve) => {
      child.on("close", resolve);
    })
  ]);
  // Whatever happens: it never allows a call by itself, and never shows the key.
  assert.doesNotMatch(out, /"permissionDecision":"(allow|ask|defer)"/u);
  assert(!(out + err).includes(API_KEY));
  return { code, err, out: out ? JSON.parse(out) : undefined };
}

async function text(stream) {
  let all = "";
  for await (const chunk of stream.setEncoding("utf8")) all += chunk;
  return all;
}

export const silent = (result) => assert.deepEqual(result, { code: 0, err: "", out: undefined });
export const denied = (result, reason) =>
  assert.deepEqual(result, {
    code: 0,
    err: "",
    out: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Blocked by Enforra: ${reason}`
      }
    }
  });
