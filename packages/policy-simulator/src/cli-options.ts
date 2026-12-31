import { parseArgs } from "node:util";

export interface CliOptions {
  policyPath: string;
  casesPath: string;
  trace: boolean;
  json: boolean;
}

const usage =
  "usage: enforra-policy-simulator --policy <policy.yaml> --cases <cases.yaml> [--json] [--trace]";

/** Refuses what it does not know, so that nobody reads "passed" about a file that was never tested. */
export function parseCliOptions(args: string[]): CliOptions {
  const { values } = parseArgs({
    args,
    options: {
      policy: { type: "string", multiple: true },
      cases: { type: "string", multiple: true },
      trace: { type: "boolean", default: false },
      json: { type: "boolean", default: false }
    }
  });
  const [policyPath, ...otherPolicies] = values.policy ?? [];
  const [casesPath, ...otherCases] = values.cases ?? [];

  if (policyPath === undefined || casesPath === undefined) {
    throw new Error(usage);
  }
  if (otherPolicies.length > 0 || otherCases.length > 0) {
    throw new Error(`--policy and --cases take one file each\n${usage}`);
  }

  return { policyPath, casesPath, trace: values.trace, json: values.json };
}
