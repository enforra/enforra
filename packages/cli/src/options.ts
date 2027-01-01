import { suggest } from "./suggest.js";

export interface ParsedOptions {
  values: Map<string, string>;
  flags: Set<string>;
}

export interface OptionSpec {
  commandName: string;
  flags?: string[];
  values?: string[];
  suggestions?: Record<string, string>;
}

/**
 * Whatever a command does not understand is an error. A check that quietly looks at another file than the one somebody
 * has named would say "passed" about something that it never read.
 */
export function parseOptions(args: string[], spec: OptionSpec): ParsedOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const allowedFlags = new Set(spec.flags ?? []);
  const allowedValues = new Set(spec.values ?? []);

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (allowedFlags.has(arg)) {
      flags.add(arg);
      continue;
    }

    if (allowedValues.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      if (values.has(arg)) {
        throw new Error(`${arg} can be used only once for ${spec.commandName}`);
      }
      values.set(arg, value);
      index += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      const name = arg.split("=", 1)[0]!;
      const error = `Unsupported option for ${spec.commandName}: ${name}.`;
      const hint = spec.suggestions?.[name];
      if (hint) throw new Error(`${error} ${hint}`);
      if (allowedValues.has(name)) {
        throw new Error(`${error} Use a space instead of '=' after ${name}.`);
      }
      if (allowedFlags.has(name)) {
        throw new Error(`${error} ${name} does not take a value.`);
      }
      const match = suggest(name, [...allowedValues, ...allowedFlags]);
      throw new Error(`${error} ${match ? `Did you mean ${match}?` : knownOptions(spec)}`);
    }

    throw new Error(`Unexpected argument for ${spec.commandName}: ${arg}. ${knownOptions(spec)}`);
  }

  return { values, flags };
}

function knownOptions({ flags = [], values = [] }: OptionSpec): string {
  const known = [...values, ...flags];
  return known.length === 0 ? "It takes none." : `It takes ${known.join(", ")}.`;
}
