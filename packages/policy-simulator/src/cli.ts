import { parseCliOptions } from "./cli-options.js";
import { formatPolicyTestRun, formatPolicyTestRunJson, runPolicyTestsFromFiles } from "./index.js";

try {
  const options = parseCliOptions(process.argv.slice(2));
  const result = await runPolicyTestsFromFiles(options.policyPath, options.casesPath, {
    trace: options.trace
  });
  if (options.json) {
    console.log(formatPolicyTestRunJson(result));
  } else {
    console.log(formatPolicyTestRun(result));
  }

  if (!result.passed) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
