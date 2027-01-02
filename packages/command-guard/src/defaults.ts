// ─── How a command line is read ─────────────────────────────────────────────

/** Programs that start the command behind them. */
export const COMMAND_STARTERS = [
  "sudo",
  "env",
  "command",
  "exec",
  "nice",
  "nohup",
  "time",
  "timeout",
  "xargs"
];

/** Words of a shell that can stand before a program. */
export const SHELL_KEYWORDS = ["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}"];

/** They change nothing and send nothing. Beside other programs, they are not worth a question. */
export const NEUTRAL_EXECUTABLES = [
  "[",
  "basename",
  "cd",
  "command",
  "cut",
  "date",
  "dirname",
  "echo",
  "exit",
  "export",
  "false",
  "grep",
  "jq",
  "ls",
  "printf",
  "pwd",
  "set",
  "sleep",
  "sort",
  "test",
  "tr",
  "true",
  "type",
  "uniq",
  "wait",
  "wc",
  "which"
];

/** Options whose value is the next word. Without them, `web` is the subcommand of `npm --prefix web install`. */
export const OPTIONS_WITH_VALUE: Readonly<Record<string, readonly string[]>> = {
  git: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"],
  npm: [
    "-C",
    "--prefix",
    "-w",
    "--workspace",
    "--registry",
    "--userconfig",
    "--globalconfig",
    "--cache",
    "--loglevel",
    "--omit",
    "--include"
  ],
  pnpm: [
    "-C",
    "--dir",
    "-F",
    "--filter",
    "--filter-prod",
    "--registry",
    "--loglevel",
    "--reporter",
    "--workspace-concurrency"
  ],
  yarn: ["--cwd", "--registry", "--cache-folder", "--modules-folder"],
  bun: ["--cwd", "--config", "--registry"],
  npx: ["-p", "--package", "-w", "--workspace", "--prefix", "--registry", "--cache"],
  pnpx: ["-p", "--package"],
  bunx: ["-p", "--package"],
  uv: ["--directory", "--project", "--python", "-p", "--index-url", "--extra-index-url"],
  aws: ["--profile", "--region", "--output", "--endpoint-url", "--query", "--ca-bundle"],
  az: ["--subscription", "-o", "--output", "--query"],
  docker: ["-H", "--host", "-c", "--context", "--config", "-l", "--log-level"],
  gcloud: ["--project", "--account", "--configuration", "--format", "--region", "--zone"],
  helm: ["-n", "--namespace", "--kube-context", "--kubeconfig"],
  kubectl: [
    "-n",
    "--namespace",
    "--context",
    "--kubeconfig",
    "--cluster",
    "--user",
    "--as",
    "-s",
    "--server"
  ],
  ssh: ["-b", "-c", "-D", "-E", "-F", "-i", "-J", "-L", "-l", "-m", "-o", "-p", "-R", "-W"],
  terraform: [],
  sudo: ["-C", "-D", "-g", "--group", "-h", "--host", "-p", "--prompt", "-R", "-u", "--user"],
  env: ["-C", "--chdir", "-u", "--unset"],
  nice: ["-n", "--adjustment"],
  time: ["-f", "--format", "-o", "--output"],
  timeout: ["-k", "--kill-after", "-s", "--signal"],
  xargs: ["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"],
  bash: ["-O", "-o", "--init-file", "--rcfile"],
  zsh: ["-o"],
  sh: ["-o"],
  node: ["-r", "--require", "--import", "--loader", "-C", "--conditions", "--env-file"],
  python: ["-W", "-X"],
  python3: ["-W", "-X"]
};

// ─── Shell & Interpreter Defaults ──────────────────────────────────────────

export const SHELL_EXECUTABLES = [
  "sh",
  "bash",
  "zsh",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "dash",
  "cmd",
  "powershell",
  "pwsh"
];

/** They take a backslash as a part of a path, and upper case as lower case. */
export const WINDOWS_SHELLS = ["cmd", "powershell", "pwsh"];

export const CODE_EXECUTABLES = [
  "node",
  "nodejs",
  "python",
  "python3",
  "python2",
  "ruby",
  "perl",
  "php",
  "deno"
];

export const PIPE_RUNTIMES = [
  "sh",
  "bash",
  "zsh",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "dash",
  "cmd",
  "powershell",
  "pwsh",
  "node",
  "nodejs",
  "python",
  "python3",
  "python2",
  "ruby",
  "perl",
  "php",
  "deno",
  "bun"
];

/** With one of these, a runtime has its program, and what comes through a pipe is data. */
export const INLINE_PROGRAM_OPTIONS: Readonly<Record<string, RegExp>> = {
  bun: /^(?:-[ep]+|--(?:eval|print)(?:=.*)?)$/,
  deno: /^eval$/,
  node: /^(?:-[ep]+|--(?:eval|print)(?:=.*)?)$/,
  nodejs: /^(?:-[ep]+|--(?:eval|print)(?:=.*)?)$/,
  perl: /^-[a-zA-Z0-9]*e$/,
  php: /^-[rf]$/,
  python: /^-[a-zA-Z]*[cm]$/,
  python2: /^-[a-zA-Z]*[cm]$/,
  python3: /^-[a-zA-Z]*[cm]$/,
  ruby: /^-[a-zA-Z0-9]*e$/
};

// ─── Secrets & Sensitive Path Defaults ──────────────────────────────────────

export const DEFAULT_SENSITIVE_PATHS = [
  "/etc/passwd",
  "/etc/shadow",
  "/root",
  "~/.ssh",
  ".ssh",
  "id_rsa",
  "id_ed25519",
  ".env",
  ".npmrc",
  ".pypirc",
  ".aws/credentials",
  "aws/credentials",
  "kubeconfig",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud"
];

export const SENSITIVE_FILE_BASENAMES = [
  ".env",
  ".envrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pgpass",
  ".my.cnf",
  ".vault-token",
  ".bash_history",
  ".zsh_history",
  "kubeconfig",
  "terraform.tfstate"
];

export const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  // `.env.production` has the same secrets as `.env`. Files with one of these four endings are made to be shared.
  /^\.env\.(?!(?:example|sample|template|dist)$)/i,
  /\.(?:pem|key|p12|pfx|ppk|jks|keystore)$/i
];

export const SENSITIVE_DIRECTORY_NAMES = [".ssh", ".aws", ".azure"];

export const SENSITIVE_PROVIDER_PATHS = [
  { name: "passwd", parent: "etc" },
  { name: "shadow", parent: "etc" },
  { name: "credentials", parent: "aws" },
  { name: "credentials", parent: ".aws" },
  { name: "gcloud", parent: ".config" },
  { name: "hosts.yml", parent: "gh" },
  { name: "config", parent: ".kube" },
  { name: "config.json", parent: ".docker" },
  { name: "environ", parent: "self" }
];

// ─── Infrastructure Defaults ────────────────────────────────────────────────

export const DEFAULT_INFRA_COMMANDS = [
  "aws",
  "gcloud",
  "az",
  "kubectl",
  "docker",
  "ssh",
  "terraform",
  "helm"
];

/** After one of these, the other words are names, such as `deploy` in `kubectl get deploy`. */
export const INFRA_READ_OPERATIONS = [
  "build",
  "describe",
  "diff",
  "events",
  "explain",
  "get",
  "history",
  "images",
  "info",
  "inspect",
  "list",
  "logs",
  "ls",
  "plan",
  "ps",
  "pull",
  "search",
  "show",
  "stats",
  "status",
  "top",
  "validate",
  "version"
];

export const INFRA_DELETE_OPERATIONS = ["delete", "destroy", "terminate", "rm"];

export const INFRA_WRITE_OPERATIONS = [
  "apply",
  "create",
  "update",
  "put",
  "set",
  "deploy",
  "rollback"
];

/** What only one of them calls so. `docker restart` is everyday work, and `kubectl rollout restart` changes a service. */
export const INFRA_OPERATIONS_OF: Readonly<
  Record<string, { deletes?: readonly string[]; writes?: readonly string[] }>
> = {
  docker: { deletes: ["prune"] },
  helm: { deletes: ["uninstall"], writes: ["install", "upgrade"] },
  kubectl: {
    writes: [
      "annotate",
      "cordon",
      "drain",
      "edit",
      "label",
      "patch",
      "replace",
      "restart",
      "scale",
      "taint",
      "uncordon",
      "undo"
    ]
  },
  terraform: { writes: ["import", "taint", "untaint"] }
};

// ─── Network Defaults ───────────────────────────────────────────────────────

export const NETWORK_DOWNLOAD_EXECUTABLES = ["curl", "wget"];

export const EXTERNAL_TRANSFER_EXECUTABLES = ["nc", "netcat", "ncat", "scp", "rsync"];

export const CURL_UPLOAD_FLAGS = [
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "-F",
  "--form",
  "--form-string",
  "-T",
  "--upload-file",
  "--json"
];

export const CURL_UPLOAD_SHORT_FLAGS = ["d", "F", "T"];

export const WGET_UPLOAD_FLAGS = ["--post-data", "--post-file"];

// ─── Files Defaults ─────────────────────────────────────────────────────────

export const FILE_READ_EXECUTABLES = ["cat", "less", "head", "tail", "more"];

export const FILE_DELETE_EXECUTABLES = ["rm", "rmdir"];

export const FILE_WRITE_EXECUTABLES = ["cp", "mv", "touch", "mkdir", "dd", "mkfs", "tee"];

export const SHELL_GLOBAL_DESTRUCTIVE_PATTERNS = ["rm -rf", "rm -fr", "dd if=", "mkfs"];

// ─── Windows Defaults ───────────────────────────────────────────────────────

/**
 * The commands of `cmd` and PowerShell with their short names, in lower case. Two are missing on purpose: `sc` is also a
 * program for services, and `type` only says what a command is in a shell of Linux.
 */
export const WINDOWS_COMMANDS: Readonly<
  Record<
    "reads" | "writes" | "deletes" | "downloads" | "changesRights" | "runsText",
    readonly string[]
  >
> = {
  reads: ["get-content", "gc"],
  writes: [
    "copy",
    "xcopy",
    "robocopy",
    "move",
    "ren",
    "rename",
    "md",
    "copy-item",
    "cpi",
    "move-item",
    "mi",
    "rename-item",
    "rni",
    "set-content",
    "add-content",
    "ac",
    "out-file",
    "new-item",
    "ni"
  ],
  deletes: ["del", "erase", "rd", "remove-item", "ri", "clear-content", "clc"],
  downloads: ["invoke-webrequest", "iwr", "invoke-restmethod", "irm", "start-bitstransfer"],
  changesRights: ["runas", "icacls", "takeown", "set-acl", "set-executionpolicy"],
  runsText: ["invoke-expression", "iex"]
};

// ─── Package Manager Defaults ───────────────────────────────────────────────

export const PACKAGE_MANAGER_EXECUTABLES = ["npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx"];

/** They run a package without a subcommand. */
export const PACKAGE_RUNNER_EXECUTABLES = ["npx", "pnpx", "bunx"];

export const PACKAGE_EXECUTION_SUBCOMMANDS = ["dlx", "exec", "x", "create"];

export const PACKAGE_INSTALL_SUBCOMMANDS = ["install", "i", "add", "ci", "setup"];

export const PACKAGE_MUTATION_SUBCOMMANDS = [
  "uninstall",
  "remove",
  "rm",
  "prune",
  "update",
  "upgrade"
];

/** They change no packages. Listed so that `npm --fund false install zod` is not taken for `npm false`. */
export const PACKAGE_OTHER_SUBCOMMANDS = [
  "audit",
  "build",
  "cache",
  "config",
  "dev",
  "info",
  "init",
  "link",
  "list",
  "login",
  "ls",
  "outdated",
  "pack",
  "publish",
  "run",
  "start",
  "store",
  "test",
  "version",
  "view",
  "why",
  "workspace",
  "workspaces"
];

export interface EcosystemPackageManager {
  installs: readonly string[];
  mutations: readonly string[];
  executes?: readonly string[];
}

/** Package managers outside the npm family. Each subcommand may be one or two words. */
export const ECOSYSTEM_PACKAGE_MANAGERS: Readonly<Record<string, EcosystemPackageManager>> = {
  pip: { installs: ["install", "download"], mutations: ["uninstall"] },
  pip3: { installs: ["install", "download"], mutations: ["uninstall"] },
  pipx: { installs: ["install", "inject"], mutations: ["uninstall", "upgrade"], executes: ["run"] },
  uv: {
    installs: ["add", "sync", "pip install", "pip sync", "tool install"],
    mutations: ["remove", "pip uninstall", "tool uninstall", "tool upgrade"],
    executes: ["tool run"]
  },
  poetry: { installs: ["add", "install"], mutations: ["remove", "update"] },
  conda: { installs: ["install", "create"], mutations: ["remove", "uninstall", "update"] },
  mamba: { installs: ["install", "create"], mutations: ["remove", "uninstall", "update"] },
  cargo: { installs: ["install", "add"], mutations: ["uninstall", "remove", "update"] },
  go: { installs: ["install", "get"], mutations: [] },
  gem: { installs: ["install"], mutations: ["uninstall", "update"] },
  bundle: { installs: ["install", "add"], mutations: ["remove", "update"] },
  composer: { installs: ["install", "require"], mutations: ["remove", "update"] },
  brew: { installs: ["install", "reinstall"], mutations: ["uninstall", "remove", "upgrade"] },
  apt: { installs: ["install"], mutations: ["remove", "purge", "upgrade", "autoremove"] },
  "apt-get": { installs: ["install"], mutations: ["remove", "purge", "upgrade", "autoremove"] },
  dnf: { installs: ["install"], mutations: ["remove", "upgrade", "autoremove"] },
  yum: { installs: ["install"], mutations: ["remove", "upgrade", "autoremove"] },
  apk: { installs: ["add"], mutations: ["del", "upgrade"] },
  winget: { installs: ["install"], mutations: ["uninstall", "upgrade"] },
  choco: { installs: ["install"], mutations: ["uninstall", "upgrade"] }
};

// ─── Git Defaults ───────────────────────────────────────────────────────────

export const GIT_READ_SUBCOMMANDS = [
  "clone",
  "pull",
  "fetch",
  "checkout",
  "diff",
  "log",
  "status",
  "blame",
  "describe",
  "grep",
  "ls-files",
  "remote",
  "rev-parse",
  "shortlog",
  "show"
];

export const GIT_WRITE_SUBCOMMANDS = [
  "push",
  "commit",
  "add",
  "branch",
  "merge",
  "rebase",
  "tag",
  "am",
  "apply",
  "cherry-pick",
  "clean",
  "init",
  "mv",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "switch"
];

export const GIT_NETWORK_READ_SUBCOMMANDS = ["clone", "pull", "fetch"];

export const GIT_EXTERNAL_TRANSFER_SUBCOMMANDS = ["push"];

// ─── Privilege Defaults ───────────────────────────────────────────────────────

export const PRIVILEGE_EXECUTABLES = ["sudo", "su", "chown", "chmod"];

export const PRIVILEGE_COMMAND_TOKENS = ["sudo", "su", "chown"];

/** Their arguments are texts and names. In a commit message, `sudo` is a word. */
export const TEXT_EXECUTABLES = [
  "echo",
  "egrep",
  "fgrep",
  "git",
  "grep",
  "man",
  "printf",
  "rg",
  "which"
];

export const DANGEROUS_CHMOD_MODES = ["777", "a+w", "o+w"];
