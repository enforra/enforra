/** The part of the plugin for Claude Code that this package uses. It is plain JavaScript, because that plugin runs as it is. */
declare module "*/claude-code/plugin/hooks/scripts.mjs" {
  export type ScriptFacts = Record<
    "deletes_data" | "reads_secrets" | "uses_network" | "hides_code" | "not_read",
    boolean
  >;
  /** Undefined when the command starts no script. `seen` holds what was read, so it must not leave this computer. */
  export function lookIntoScripts(given: {
    command: string;
    folder: string;
    isPowerShell?: boolean;
  }): Promise<{ facts: ScriptFacts; seen: string } | undefined>;
}
