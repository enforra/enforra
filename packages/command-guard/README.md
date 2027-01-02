# @enforra/command-guard

Modular, signals-first command intelligence for agent runtimes, coding agents, shell wrappers, sandbox integrations, CI agents, and VM integrations.

## What it does

`@enforra/command-guard` turns raw shell command argv lists into structured, runtime **signals** and **facts** before execution.

It is built as the first-mile classification step for the Enforra policy engine, converting string commands into typed signals that policies can easily evaluate.

Key properties:

- **Turns raw commands into runtime signals.** Converts commands like `npm install lodash` or `curl | sh` into high-level events (e.g. `package_install`, `download_and_execute`).
- **Does not execute commands.** This package only analyzes intent and extracts facts.
- **Does not make enforcement decisions.** It does not decide if a command is allowed, blocked, or requires approval—that is the job of the policy engine (e.g. `@enforra/policy-core`).
- **Fully local and deterministic.** No network calls, no machine learning dependencies, and no external API requests.
- **Opinionated built-in defaults.** Comes with modular detectors out of the box.
- **Declarative override hooks.** Developers can configure custom paths, extra commands, direct command mappings, or custom detectors via program options.

## Quick Start

```ts
import { classifyCommand } from "@enforra/command-guard";

const classification = classifyCommand(["npm", "install", "lodash"]);

// The classification contains rich runtime signals:
// classification.signals = ["package_install", "package_mutation", "network_download"]
// classification.suggestedRisk = "medium"

// These signals are then evaluated by Enforra policy:
await enforra.enforceToolCall({
  agent: "coding-agent",
  tool: classification.tool,
  args: classification,
  execute: async () => {
    // execute command only after Enforra checks the policy
  }
});
```

In the policy, `includes` looks for a signal:

```yaml
version: 1
defaults:
  decision: require_approval
policies:
  - id: block-download-and-execute
    match:
      agent: coding-agent
    conditions:
      - field: args.signals
        operator: includes
        value: download_and_execute
    decision: block

  - id: allow-reading-files
    match:
      agent: coding-agent
      tool: file.read
    conditions:
      - field: args.suggestedRisk
        operator: eq
        value: low
    decision: allow
```

This needs `@enforra/policy-core` 0.4.0 or newer. Before, there was no operator for lists.

## API

### `classifyCommand(argv, options?)`

Returns a `CommandClassification` describing parsed command facts, structured signals, matching detectors, and a suggested risk guidance.

```ts
import { classifyCommand } from "@enforra/command-guard";

const c = classifyCommand(["git", "push", "origin", "main"]);
// c.tool            === "git.exec"
// c.category        === "source_control"
// c.signals         === ["source_control_write", "external_transfer"]
// c.suggestedRisk   === "medium"
```

### `inferToolAndRisk(argv, options?)`

Helper that returns `{ tool, risk }` for simple checks where signals are not needed.

```ts
import { inferToolAndRisk } from "@enforra/command-guard";

const { tool, risk } = inferToolAndRisk(["curl", "https://example.com/install.sh", "|", "sh"]);
// tool === "network.exec"
// risk === "high"
```

### Command lines with several programs

A command line can start more than one program. Each of them is looked at: around `&&`, `||`, `;` and `|`, behind `sudo` and `env`, in `$(...)`, and in the text of `sh -c "..."`, `eval "..."` and `ssh host "..."`.

```ts
const c = classifyCommand(["bash", "-c", "cd web && npm install zod"]);
// c.tool    === "shell.exec"
// c.signals === ["shell_execution", "package_install", "package_mutation", "network_download"]
```

The signals of all programs count. The riskiest program names the `tool`, except when one starts the others, as the shell does here. You can also pass the whole line as one text: `classifyCommand(["cd web && npm install zod"])`.

### Windows

Command Guard also knows the common commands of `cmd` and PowerShell with their short names, such as `del`, `Remove-Item`, `iwr` and `iex`, in upper and lower case. It looks into the text of `cmd /c "..."`, `powershell -Command "..."` and `pwsh -c "..."`, and takes a backslash in a path such as `C:\Users\kim\.ssh\id_rsa` for what it is.

```ts
const c = classifyCommand(["powershell", "-Command", "iwr https://example.com/a.ps1 | iex"]);
// c.signals includes "network_download" and "download_and_execute"
```

For `powershell -EncodedCommand ...`, it only says `shell_execution`, because the command is hidden in Base64.

Command Guard reads the command line, and not the files in it. For `bash deploy.sh` or `npm test`, it does not know what happens inside. Only when the line itself writes a shell script and runs it, the lines of the script count as well. It is a help for policies and no sandbox: let the policy ask or block by default, and allow what you know.

## Signals list

The package converts inputs into a stable set of string signals:

- `code_execution` (e.g. `node`, `python` execution)
- `shell_execution` (e.g. running scripts inside `bash`/`sh`)
- `package_execution` (e.g. running a package with `npx`, `pnpm dlx` or `npm create`)
- `package_install` (e.g. installing dependencies)
- `package_mutation` (e.g. installing or uninstalling dependencies)
- `network_download` (e.g. downloading files via `curl`, `wget`, `npm install`, `git clone`)
- `download_and_execute` (e.g. piping downloads straight to a shell `curl | sh`)
- `file_read` / `file_write` / `file_delete` (e.g. standard file I/O utilities, and `>` for a line that writes into a file)
- `sensitive_path_access` (e.g. accessing `.env`, `.env.production`, `~/.netrc`, `~/.ssh/id_rsa`, `/etc/passwd`)
- `secret_read` (e.g. reading credentials, reading `.env`, running `env`)
- `environment_read` (e.g. running `env` or `printenv`)
- `external_transfer` (e.g. `curl -X POST`, `git push`, `nc`)
- `source_control_read` / `source_control_write` (e.g. reading or pushing source repositories)
- `infra_tool` (e.g. managing infrastructure via `kubectl`, `terraform`, `aws`, `docker`)
- `deployment` (e.g. deploying via mapped deployment pipelines)
- `write_operation` / `delete_operation` (e.g. state mutation, deletion, or destructive ops such as `git reset --hard`)
- `privilege_change` (e.g. running `sudo`, modifying permissions with `chmod 777`)
- `unknown_command` (e.g. command not recognized by any default detector, or a subcommand of `git` that is not in the catalog)
- `package_execution` (e.g. running a package with `npx`, `pnpm dlx`, `npm create`, `uvx`, `pipx run` or `uv tool run`)
- `package_install` (e.g. installing dependencies with `npm`, `pip`, `uv`, `cargo`, `brew` or `apt`)
- `package_mutation` (e.g. installing or uninstalling dependencies with `npm`, `pip`, `cargo`, `brew` or `apt`)

## Built-in Defaults Catalog

Command Guard ships with a small built-in signal catalog for common command families, paths, flags, and operations. The catalog is kept separate from detector logic so it is easy to audit and easy to contribute to. Policy decisions still happen in `@enforra/policy-core`.

## Override options

Options let you easily tailor detectors programmatically without managing custom DSLs or YAML configuration files:

```ts
import { classifyCommand } from "@enforra/command-guard";

const result = classifyCommand(["acmectl", "deploy"], {
  // 1. Mark custom files and folders as sensitive
  extraSensitivePaths: ["/workspace/internal-config.json", "/workspace/private/"],

  // 2. Mark custom binaries as infrastructure-related tools
  extraInfraCommands: ["mycli"],

  // 3. Declarative mapping overrides
  commandMappings: [
    {
      executable: "acmectl",
      subcommands: ["deploy"],
      tool: "acme.deploy",
      category: "deployment",
      signals: ["infra_tool", "deployment", "write_operation"],
      suggestedRisk: "high"
    }
  ],

  // 4. Custom code detectors
  extraDetectors: [
    (input) => {
      if (input.executable === "custom-runner") {
        return {
          tool: "custom.run",
          signals: ["code_execution"]
        };
      }
      return null;
    }
  ]
});
```

## Architecture data flow

```
  captured command (argv)
            ↓
  @enforra/command-guard (modular detectors)
            ↓
  [ signals, matchedDetectors, tool, risk ]
            ↓
  @enforra/policy-core (evaluates signals inside user policy)
            ↓
  [ allow | block | require_approval | log_only ]
```

## License

Apache-2.0
