import { execFileSync } from "child_process";
import { existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { runVercelAIDemo, type DemoResult } from "./vercel-ai.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function findWorkspaceRoot(dir: string): string {
  if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
    return dir;
  }
  const parent = dirname(dir);
  if (parent === dir) {
    throw new Error("Could not find workspace root");
  }
  return findWorkspaceRoot(parent);
}

async function main() {
  const rootDir = findWorkspaceRoot(__dirname);
  const policyPath = join(rootDir, "policies", "starter", "cross-framework.yaml");
  const auditPath = join(
    rootDir,
    "examples",
    "demos",
    "cross-framework-governance",
    ".enforra",
    "audit.jsonl"
  );

  console.log("=".repeat(80));
  console.log("                 ENFORRA CROSS-FRAMEWORK GOVERNANCE DEMO");
  console.log("=".repeat(80));
  console.log(`Shared Policy: ${policyPath}`);
  console.log(`Audit Log:     ${auditPath}\n`);

  console.log("⏳ Running Vercel AI SDK (Node.js) tool execution...");
  const vercelResults = await runVercelAIDemo(policyPath, auditPath);

  console.log("⏳ Running LangGraph (Python) tool execution...");
  const langgraphScript = join(
    rootDir,
    "examples",
    "demos",
    "cross-framework-governance",
    "src",
    "langgraph-demo.py"
  );
  const langgraphResults = runPythonDemo(langgraphScript, policyPath, auditPath);

  console.log("⏳ Running OpenAI Agents SDK (Python) tool execution...\n");
  const openaiScript = join(
    rootDir,
    "examples",
    "demos",
    "cross-framework-governance",
    "src",
    "openai-agents-demo.py"
  );
  const openaiResults = runPythonDemo(openaiScript, policyPath, auditPath);

  // Print Comparison Table
  console.log("┌" + "─".repeat(78) + "┐");
  console.log("│" + "  SCENARIO COMPARISON TABLE".padEnd(78) + "│");
  console.log(
    "├" +
      "─".repeat(24) +
      "┬" +
      "───────────" +
      "┬" +
      "───────────" +
      "┬" +
      "───────────" +
      "┬" +
      "───────────" +
      "┤"
  );
  console.log(
    "│ " +
      "Scenario (Tool)".padEnd(22) +
      " │ " +
      "Vercel AI".padEnd(9) +
      " │ " +
      "LangGraph".padEnd(9) +
      " │ " +
      "OpenAI Ag".padEnd(9) +
      " │ " +
      "Consistent?".padEnd(9) +
      " │"
  );
  console.log(
    "├" +
      "─".repeat(24) +
      "┼" +
      "───────────" +
      "┼" +
      "───────────" +
      "┼" +
      "───────────" +
      "┼" +
      "───────────" +
      "┤"
  );

  let differences = 0;
  for (const [i, v] of vercelResults.entries()) {
    const lg = langgraphResults[i]?.decision ?? "missing";
    const oa = openaiResults[i]?.decision ?? "missing";

    const consistent = v.decision === lg && lg === oa;
    differences += consistent ? 0 : 1;
    const consistentStr = consistent ? "✅ YES" : "❌ NO";

    const scenarioName = `${v.tool} (${formatArgs(v.args)})`;

    console.log(
      "│ " +
        truncate(scenarioName, 22).padEnd(22) +
        " │ " +
        colorDecision(v.decision).padEnd(9) +
        " │ " +
        colorDecision(lg).padEnd(9) +
        " │ " +
        colorDecision(oa).padEnd(9) +
        " │ " +
        consistentStr.padEnd(9) +
        " │"
    );
  }
  console.log(
    "└" +
      "─".repeat(24) +
      "┴" +
      "───────────" +
      "┴" +
      "───────────" +
      "┴" +
      "───────────" +
      "┴" +
      "───────────" +
      "┘"
  );

  if (differences > 0) {
    throw new Error(`${differences} decisions are not the same in all three frameworks.`);
  }

  console.log("\n" + "=".repeat(80));
  console.log("🛡️  WHAT THIS SHOWS");
  console.log("=".repeat(80));
  console.log("1. The tools are written the way each framework wants them:");
  console.log("   - LangGraph and the OpenAI Agents SDK called them in their own runner.");
  console.log("   - For the Vercel AI SDK, this demo called execute() itself. No model took part.");
  console.log("2. Enforra applies policy before the tool callback runs:");
  console.log("   - Safe file read executed the callback content: '// main application code'.");
  console.log("   - Forbidden .env file read was blocked before the callback could be executed.");
  console.log("3. The caller owns execution:");
  console.log(
    "   - Enforra did not invoke the tools itself; it intercepted the request, evaluated policy,"
  );
  console.log("     and let the framework/host execute the allowed callback.");
  console.log("4. The decision is consistent across frameworks:");
  console.log("   - Every decision above was the same in all three, in JavaScript and in Python.");
  console.log("=".repeat(80) + "\n");
}

function runPythonDemo(script: string, policyPath: string, auditPath: string): DemoResult[] {
  try {
    return JSON.parse(
      execFileSync("python3", [script, policyPath, auditPath], { encoding: "utf8" })
    );
  } catch (error) {
    throw new Error(
      "The Python part did not run. Install what it needs: pip install -r examples/demos/cross-framework-governance/requirements.txt",
      { cause: error }
    );
  }
}

function truncate(str: string, len: number): string {
  return str.length > len ? str.slice(0, len - 3) + "..." : str;
}

function formatArgs(args: Record<string, unknown>): string {
  if (args.path) return String(args.path).split("/").pop() || "";
  if (args.command) return String(args.command);
  if (args.title) return String(args.title);
  if (args.amount) return `$${args.amount}`;
  return JSON.stringify(args);
}

function colorDecision(decision: string): string {
  // Simple uppercase/color representation (we avoid raw color codes in pads to keep alignment)
  switch (decision) {
    case "allow":
      return "ALLOW";
    case "block":
      return "BLOCK";
    case "require_approval":
      return "APPROVE";
    case "log_only":
      return "LOG_ONLY";
    default:
      return decision.toUpperCase();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
