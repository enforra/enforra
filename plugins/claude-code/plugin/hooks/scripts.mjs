/**
 * What the scripts do that a command starts.
 *
 * `python3 cleanup.py` shows a name, and not what happens. So the script is read here, on your computer, and Enforra gets
 * a yes or a no to a few questions. No line of it is sent. This file sends nothing at all: enforra.mjs does.
 *
 * It looks for the usual ways to do something. It runs nothing, does not follow what a script imports, and somebody who
 * wants to can write code that it does not see through. Where it knows that it cannot see something, it says so.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const MAX_SCRIPT_BYTES = 1_000_000;
const MAX_BYTES = 2_000_000; // of all scripts that one command starts
const MAX_SCRIPTS = 20; // that one command starts, together with the scripts that they start
const MAX_LOADED = 50; // files of the project that they import
const MAX_UPWARDS = 20; // folders in which package.json may lie
const MAX_PLACES = 500; // where they may lie
const MAX_STARTS = 5_000; // in one script
const MAX_FOLDERS = 16;
const MAX_NESTED = 5; // sh -c "sh -c '...'"
const MAX_BRACKETS = 40; // $( $( $( ... ) ) )
const MAX_STARTERS = 10; // sudo env nice ...
const MAX_VALUES = 30; // of one variable
const MAX_VALUE = 300; // letters
const MAX_READ = 10; // variables of one `read` that can hold the name of a file, together with its options
const MAX_FILLED = 1_000_000; // letters of all the values that are put in for variables, in the scripts that one command starts

const words = (text) => new Set(text.trim().split(/\s+/u));

/** Stands in a word for what the shell puts in there: the output of `$( )`. */
const PUT_IN = "$_";
/** A whole statement that is put in: a line with nothing but `$CODE` or `$(cat x.sh)`. */
const IS_PUT_IN =
  /(?:(?:^|[;&|({]|\b(?:then|do|else))\s*|\n(?:(?!\n)\s)*)\$(?:\w+|\{\w+\})\s*(?=$|[;&|\n)}])/u;

/** Programs that run a file: the options that hold code instead of a file, the ones that a value follows, and the ones that only check it. */
const RUNS_A_FILE = [
  {
    kind: "shell",
    name: /^(?:ba|z|da|k|a|fi|c|tc|mk|rba|ya|ok|o|y)?sh[0-9.-]*$/u, // bash, zsh-5.9, ksh93
    code: /^-(?=[a-z]*c)[a-z]+$/iu, // written like this, it reads a long word only once
    value: /^(?:[-+][a-z]*[oO]|--rcfile|--init-file)$/u,
    onlyChecks: /^-(?=[a-z]*n)[a-z]+$/u
  },
  {
    kind: "python",
    name: /^(?:i?python|pypy|py)[0-9.]*w?$/u,
    code: /^-[bBdEiIOqsSuvx]*c/u,
    value: /^-[WX]$/u
  },
  {
    kind: "node",
    name: /^(?:node|nodejs|bun|deno|tsx|ts-node)$/u,
    code: /^(?:-[pe]|-pe|--(?:eval|print)(?:=[\s\S]*)?|eval)$/u,
    value: new RegExp(
      "^(?:-[CPcr]|--(?:require|import|loader|experimental-loader|conditions|project|tsconfig|config|import-map|env-file|env-file-if-exists|cwd" +
        "|preload|watch-path|input-type|title|test-(?:name-pattern|reporter|reporter-destination)))$",
      "u"
    ),
    onlyChecks: /^--check$/u
  },
  {
    kind: "node",
    name: /^(?:nodemon|ts-node-dev|pm2|forever)$/u,
    code: /(?!)/u,
    value: /^-(?:[deinwx]|-(?:config|delay|exec|ext|ignore|name|watch))$/u
  },
  {
    kind: "other",
    name: /^(?:perl|ruby|lua|luajit|rscript|osascript)[0-9.]*$/u,
    code: /^-[0ailnpw]*[eE]/u,
    value: /^-[Ir]$/u
  },
  {
    kind: "other",
    name: /^php[0-9.]*$/u,
    code: /^-[rBRE]$/u,
    value: /^-[cdz]$/u,
    onlyChecks: /^-l$/u
  },
  {
    kind: "other",
    name: /^(?:pwsh|powershell)$/u,
    code: /^-(?:c|command|e|ec|enc|encodedcommand)$/iu,
    value: /^-(?:ExecutionPolicy|ep|ex)$/iu
  }
];
const IS_SQL = /\.sql$/iu;
/** What they read from outside is SQL, whatever the file is called: `mysql shop < dump`. */
const GETS_SQL = words("psql mysql mariadb sqlite3 duckdb sqlcmd clickhouse-client cockroach usql");
/** So is the file behind their -f. With mysql, this letter means something else. */
const NAMES_SQL = words("psql duckdb cockroach usql snowsql");
/** Nobody can say here what scripts in these languages do: Tcl, Haskell, Crystal, Nim, Zig, OCaml, Racket, Clojure, Raku, Nushell, and those of Windows. */
const IS_NOT_KNOWN =
  /^(?:r(?:un)? )?\S+\.(?:tcl|exp|l?hs|cr|nim|zig|ml|rkt|clj|raku|nu|vbs|bat|cmd)$/iu;
/**
 * They do many things. A file is run where all of this stands behind their name, and options do not count: `go run x.go`,
 * `java -cp lib X.java`, `psql shop -f x.sql`, `mysql shop < x.sql`.
 */
const RUNS_A_SOURCE = new Map(
  Object.entries({
    go: /^run \S+\.go$/iu,
    java: /^\S+\.java$/iu,
    swift: /^\S+\.swift$/iu,
    kotlin: /^\S+\.kts$/iu,
    kotlinc: /^\S+\.kts$/iu,
    groovy: /^\S+\.groovy$/iu,
    dotnet: /^(?:(?:run|script) )?\S+\.csx?$/iu,
    dart: /^(?:run )?\S+\.dart$/iu,
    elixir: /^\S+\.exs?$/iu,
    mix: /^run \S+\.exs?$/iu,
    julia: /^\S+\.jl$/iu,
    scala: /^(?:run )?\S+\.sc(?:ala)?$/iu,
    "scala-cli": /^(?:run )?\S+\.sc(?:ala)?$/iu,
    "rust-script": /^\S+\.rs$/iu,
    awk: /^\S+\.awk$/iu,
    gawk: /^\S+\.awk$/iu,
    mawk: /^\S+\.awk$/iu,
    rails: /^r(?:unner)? \S+\.rb$/iu,
    jupyter: /^(?:execute|nbconvert) \S+\.ipynb$/iu,
    "jupyter-execute": /^\S+\.ipynb$/iu,
    "jupyter-nbconvert": /^\S+\.ipynb$/iu,
    nbconvert: /^\S+\.ipynb$/iu,
    papermill: /^\S+\.ipynb$/iu,
    mongosh: /^(?:\S+ )?\S+\.js$/iu,
    mongo: /^(?:\S+ )?\S+\.js$/iu,
    ...Object.fromEntries(
      "psql mysql mariadb sqlite3 duckdb sqlcmd clickhouse-client cockroach usql snowsql bq wrangler prisma"
        .split(" ")
        .map((name) => [name, IS_SQL])
    ),
    ...Object.fromEntries(
      "tclsh wish expect runghc runhaskell crystal nim zig ocaml racket clojure clj bb raku cscript wscript nu"
        .split(" ")
        .map((name) => [name, IS_NOT_KNOWN])
    )
  })
);
/** The file that one of these options names is run as well, before the script. */
const RUNS_FIRST =
  /^(?:-r|--(?:require|import|loader|experimental-loader|preload|rcfile|init-file))(?:=(.*))?$/su;
/** `coverage run x.py`, `python3 -m pdb x.py`. */
const RUNS_PYTHON = new RegExp(
  "^(?:i?pdb|pudb|cprofile|profile|trace|coverage|debugpy|viztracer|pyinstrument|scalene|kernprof|line_profiler|memory_profiler|mprof" +
    "|torchrun|torch\\.distributed\\.(?:run|launch)|accelerate(?:\\.commands\\.launch)?|streamlit|chainlit|marimo)$",
  "u"
);
/** Modules that are installed. Another one after `git pull` may be a file that has just come. */
const INSTALLED_MODULES =
  words(`alembic black build celery compileall coverage django ensurepip flake8 flask gunicorn http ipykernel isort json jupyter mkdocs mypy
  notebook nox pip pre_commit py_compile pylint pytest ruff site sphinx sysconfig tarfile timeit tox twine unittest uv uvicorn venv virtualenv wheel zipfile`);
/** `npm run build` starts a line of package.json, together with those that npm runs before and after it. */
const MANAGES_PACKAGES = /^(?:npm|pnpm|yarn|bun)$/u;
const IN_A_FOLDER = /^(?:-C|--(?:prefix|dir|cwd))(?:=([\s\S]*))?$/u;
/** `pnpm --filter shop build`: nobody can tell here where that package lies. */
const OF_OTHER_PACKAGES = /^(?:-[rwF]|-ws|--(?:recursive|workspaces?|filter))(?:=|$)/u;
/** Options of a package manager that take the next word. */
const TAKES_A_WORD = new RegExp(
  "^(?:-[CF]|--(?:prefix|dir|cwd|filter|workspace|loglevel|reporter|registry|config|userconfig|env-file|cache|cache-folder|store-dir" +
    "|modules-folder|mutex|network-timeout|network-concurrency|workspace-concurrency))$",
  "u"
);
/** What npm knows and may start something. */
const ORDERS_OF_NPM =
  /^(?:run(?:-script)?|exec|x|t|tst|test|start|stop|restart|i|ci|install|clean-install)$/u;
const SHORT_FOR = new Map(
  Object.entries({
    t: "test",
    tst: "test",
    i: "install",
    ci: "install",
    "clean-install": "install"
  })
);
/** `a() {`, `function a` */
const DEFINES_A_FUNCTION = /^[ \t]*(?:function[ \t]+[\w:.-]+|[\w:.-]+[ \t]*\(\))/mu;
const IS_SCRIPT = /\.(?:sh|bash|zsh|ksh|pyw?|[cm]?[jt]sx?|rb|pl|php|lua|ps1)$/iu;

/** They start the program that is named after them. The letters are their options that a value follows. */
const STARTERS = new Map(
  Object.entries({
    sudo: "CDRTUghpu",
    doas: "Cu",
    env: "Cu",
    nohup: "",
    timeout: "ks",
    gtimeout: "ks",
    nice: "n",
    ionice: "cnp",
    setsid: "",
    stdbuf: "eio",
    command: "",
    exec: "a",
    builtin: "",
    time: "fo",
    xargs: "EILPadns",
    caffeinate: "tw",
    busybox: "",
    noglob: "",
    nocorrect: "",
    repeat: "",
    "-": "" // zsh
  })
);
/** `uv run python x.py`, `npx tsx x.ts`. */
const PACKAGE_RUNNERS = words(
  "uv uvx poetry pipenv pipx pdm rye hatch conda npx bunx npm pnpm yarn bun bundle"
);
const BEFORE_A_COMMAND = words("if then elif else while until do ! { coproc always");
/** Words of the shell itself. After most of them, a command or another one can follow. */
const OWN_WORDS = words(
  "if then elif else fi while until do done { } ! time coproc always for foreach select repeat function case esac [["
);
/** sh does not know these. */
const NOT_IN_SH = words("time coproc always foreach select function [[");
/** Behind them stands a name or a number, and then one of the shell's own words again: `for x do`, `coproc N {`, `repeat 3 {`. */
const TAKES_A_NAME = words("for foreach select repeat coproc function");
/** `x=1`, `x[0]+=1` */
const IS_A_VALUE = /^\w+(?:\[[^=]*\])?\+?=/u;
/** They do not read everything alike: bash, sh as on Debian, and zsh as on a Mac. */
const SHELLS = ["bash", "sh", "zsh"];
/** Two words in a row, a path or the name of a file. No sum looks like that. */
const LOOKS_LIKE_A_COMMAND =
  /[\w)\]}"']\s+[\w$~./"'`({]|(?:^|[\s;&|(])[.~]{0,2}\/|(?<!\w)\d*[a-z_]\w*\.\w/iu;
/** They start a program or a line of shell that stands somewhere in their arguments: `flock lock ./x.sh`, `su -c 'python3 x.py'`. */
const PASS_ON =
  words(`su runuser sg script tmux screen watch parallel trap flock strace ltrace taskset chrt chroot unshare nsenter setarch systemd-run
  xvfb-run dbus-run-session unbuffer entr at start-stop-daemon firejail bwrap`);
/** The same on another computer or in a container. A file that lies here as well is taken for the same one. */
const PASS_ON_ELSEWHERE = words("ssh docker podman nerdctl kubectl oc vagrant multipass");
/** What every shell reads in the same way where it looks for the end of a sum: `$(a ")")`, `${a}`, "a", `a`, (a) and [a]. */
const HAS_ONE_MEANING = new RegExp(
  "\\$\\((?:[^()\"'`\\\\]|\\\\.|'(?:[^'$]|\\$(?!\\())*'|\"(?:[^\"\\\\$`]|\\\\[^$]|\\\\?\\$(?![({]))*\")*\\)|\\$\\{[^(){}\"'`\\\\]*\\}" +
    "|([\"'])[^()[\\]{}\"'`\\\\]*\\1|`[^`()[\\]\\\\]*`|\\([^()[\\]{}\"'`\\\\]*\\)|\\[[^()[\\]{}\"'`\\\\]*\\]",
  "gsu"
);
/** What stands after them is only a text. */
const ONLY_TEXT = words(
  "echo printf grep egrep fgrep zgrep rg ag ack pgrep pkill log info warn warning error err die fail fatal say note debug success usage msg"
);
/** `git commit -m "..."`, `gh pr create --body "..."`. */
const TAKES_A_MESSAGE = words("git gh glab hg svn jj");
const IS_A_MESSAGE =
  /^(?:-[a-zA-Z]*[bmnt]|--(?:body|description|grep|message|notes|subject|title))$/u;

/** Programs that the system or a package manager put there. */
const INSTALLED = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\//u;
/** Every shell of yours reads these when it starts, so a command that reads them again changes nothing. */
const STARTS_WITH =
  /^(?:\.(?:bashrc|bash_profile|profile|zshrc|zprofile|zshenv)|\.nvm\/nvm\.sh|\.cargo\/env|(?:mini|ana)conda3\/etc\/profile\.d\/conda\.sh)$/u;

/** They bring files from elsewhere or put back others, so what lies there now may not be what will run. */
const BRINGS_FILES = {
  git: /^(?:checkout|switch|pull|merge|rebase|reset|restore|apply|am|stash|cherry-pick|revert|clone|submodule)$/u,
  tar: /^(?:--extract|-?(?=[a-zA-Z]*x)[a-zA-Z]+)$/u,
  bsdtar: /^(?:--extract|-?(?=[a-zA-Z]*x)[a-zA-Z]+)$/u,
  cpio: /^(?:--extract|-(?=[a-zA-Z]*i)[a-zA-Z]+)$/u,
  curl: /^(?:-(?=[a-zA-Z]*O)[a-zA-Z]+|--remote-name(?:-all)?)$/u,
  wget: /^/u,
  aria2c: /^/u,
  unzip: /^/u,
  "7z": /^/u,
  "7za": /^/u,
  "7zz": /^/u,
  unrar: /^/u,
  gunzip: /^/u,
  bunzip2: /^/u,
  unxz: /^/u,
  unzstd: /^/u,
  gzip: /^-[a-z]*d/u,
  bzip2: /^-[a-z]*d/u,
  xz: /^-[a-z]*d/u,
  zstd: /^-[a-z]*d/u,
  uudecode: /^/u,
  patch: /^/u,
  svn: /^/u,
  hg: /^/u,
  aws: /^(?:cp|sync|get-object)$/u,
  gsutil: /^(?:cp|rsync)$/u,
  gcloud: /^(?:cp|rsync|scp)$/u,
  gh: /^(?:download|clone|checkout)$/u,
  docker: /^cp$/u,
  kubectl: /^cp$/u,
  rclone: /^(?:copy|copyto|sync)$/u
};

const FETCHES = /^(?:curl|wget|aria2c|scp|rsync|base64|xxd|openssl|gpg)$/u;
/** They change the files that they are given. */
const EDITS = /^(?:tee|ed|ex|vim?|nvim|sponge|truncate)$/u;
/** Code that writes a file. If it names the script, the script is another one afterwards. */
const WRITES_FILES = /["'][wax]b?\+?["']|write|cop(?:y|ie)|renam|mov|replace\(/iu;
/** `eval "$(ssh-agent)"` and the like set up the shell. */
const SETS_UP =
  words(`ssh-agent gpg-agent keychain brew pyenv rbenv nodenv jenv goenv direnv fnm mise rtx asdf starship conda mamba micromamba opam
  dircolors zoxide minikube docker-machine luarocks`);

/** What a build makes again, seen from the folder of the project. */
const MADE_AGAIN = new RegExp(
  "^(?:\\./(?:\\.\\./){0,5})?(?:(?:[\\w@-][\\w.@-]*|\\*\\*?)/){0,4}(?:node_modules|dist|build|out|target|coverage|tmp|temp|__pycache__" +
    "|htmlcov|test-results|playwright-report|\\.?venv|[\\w.*-]{1,60}\\.egg-info" +
    "|\\.(?:cache|next|nuxt|output|svelte-kit|turbo|pytest_cache|mypy_cache|ruff_cache|parcel-cache|tox|nyc_output))(?:/|$)|^/(?:var/)?tmp/[^/]|\\.(?:log|tmp|py[co]|pid|sock)$",
  "u"
);
/** `./..` is what `$(cd "$(dirname "$0")/.." && pwd)` becomes. Such a script knows where its project is. `../dist` can be anywhere. */
const FROM_THE_SCRIPT = /^\.\/(?:\.\.\/)+/u;

const MY_HOME = (homedir() || "/").replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&"); // in a pattern
/** Files that hold keys and passwords. The public half of a key, the names of known computers and an example file hold none. */
const KEY_FILES =
  "\\.ssh/(?!(?:known_hosts|config|authorized_keys)\\b|[\\w.*${}#-]{0,99}\\.pub\\b)|\\bid_(?:(?:rsa|dsa|ecdsa|ed25519)\\b|\\*)(?!\\.pub)|(?<![\\w.-])\\.\\w[\\w.-]{0,40}/\\.?credentials\\b|\\.aws/(?:sso|[*{$])|\\.netrc\\b" +
  "|\\.pgpass\\b|\\.git-credentials\\b|\\.kube/(?:config|[*{$])|\\.docker/(?:config\\.json|[*{$])|\\.gnupg/|\\.config/(?:gcloud|gh)/|\\.vault-token\\b|(?<![\\w\\s])\\.pypirc\\b|(?:~|HOME\\}?|/root|/(?:home|Users)/[\\w.-]{1,40}|" +
  MY_HOME +
  ")/\\.npmrc\\b|\\.(?:ba|z)sh_history\\b|\\.password-store/|\\.azure/\\w{0,40}[tT]oken|\\.codex/auth\\.json|/etc/shadow\\b|/proc/[^/\\s]{1,20}/environ\\b|\\bLogin Data\\b|\\b(?:key4\\.db|logins\\.json)\\b";
/** `tar czf x.tgz ~/.ssh` takes all of them. In `~/.aws/*`, `~/.aws/{credentials,config}` and `~/.aws/$name`, some of them are. */
const IS_KEY_FOLDER =
  /(?:^|\/)\.(?:ssh|aws|gnupg|kube|docker|password-store|config\/(?:gcloud|gh))(?:\.(?:bak|backup|old|orig))?\/?$/u;
/** So does `tar czf - ~`, `rsync -a /root/ host:x`, and a copy of the whole disk. */
const isHome = (path) =>
  /^(?:(?:~|\$(?:HOME|\{HOME\})|\/root|\/(?:home|Users)(?:\/[^/]+)?)\/?|\/)$/u.test(path) ||
  path.replace(/\/$/u, "") === homedir();
const SETTINGS_FILE =
  "(?:^|[/@'\"`])\\.env(?!\\.(?:example|sample|template|dist|defaults))(?:\\.[\\w-]+)?$";
const IS_KEY_FILE = new RegExp(`${KEY_FILES}|${SETTINGS_FILE}`, "u");
const IS_SETTINGS_FILE = new RegExp(SETTINGS_FILE, "u");

const NOTHING_FOUND = {
  deletes_data: false,
  reads_secrets: false,
  uses_network: false,
  hides_code: false,
  not_read: false
};

/**
 * What Enforra gets to know, or nothing when the command starts no script. `seen` stays here: it is different as soon as
 * one of the files is, and the same in all our plugins and on every computer.
 */
export async function lookIntoScripts(call) {
  try {
    return await readScripts(call);
  } catch {
    // whatever it was, the script was not read
    return { facts: { ...NOTHING_FOUND, not_read: true }, seen: "failed" };
  }
}

async function readScripts({ command, folder, isPowerShell = false }) {
  const facts = { ...NOTHING_FOUND };
  const seen = [];
  const fromHere = (path) => relative(folder, path).replaceAll(sep, "/");
  const known = new Map(); // and whether they show all variables on the screen
  const libraries = new Set();
  const loaded = new Set();
  const asked = new Set();
  let size = 0;
  const shared = { left: MAX_FILLED, passedOn: new Set() };
  // The command itself is sent, so only its scripts are looked into. `isOwn`: it is the command and no script.
  const open = [
    {
      ...startedBy(command, [folder], { isPowerShell, lines: { read: new Map(), shared } }),
      isOwn: true
    }
  ];
  const lookIntoLoaded = async (file, kind, folders, given) => {
    for (const { path, text, state, part } of await loadedBy(file, kind, folders)) {
      const same = `${path} ${part}`;
      if (loaded.has(same)) continue;
      loaded.add(same);
      seen.push([fromHere(path), text ?? state]);
      size += part.length;
      const around = [...new Set([...folders, dirname(path)])];
      if (text === undefined || size > MAX_BYTES) facts.not_read = true;
      else
        open.push({
          scripts: lookInto(part, kind, around, facts, { ...given, isLoaded: true }),
          folders: around,
          isOwn: false,
          isCaught: true
        });
    }
  };
  for (let next = open.shift(); next; next = open.shift()) {
    const { scripts, folders, isOwn } = next;
    for (const {
      kind,
      paths = [],
      text,
      entry,
      isInline,
      isUnseen,
      isMaybe,
      isLibrary,
      isCaught: isCaughtHere
    } of scripts) {
      if (isUnseen && isMaybe === THERE) continue;
      const isCaught = !isOwn && (next.isCaught || isCaughtHere);
      const question = JSON.stringify([
        kind,
        paths,
        entry,
        isInline && text,
        isUnseen,
        isMaybe,
        isLibrary,
        isCaught
      ]);
      if (asked.has(question)) continue;
      asked.add(question);
      if (known.size >= MAX_SCRIPTS || asked.size > MAX_PLACES)
        return { facts: { ...facts, not_read: true }, seen: JSON.stringify([...seen, "more"]) };
      if (isInline) {
        await lookIntoLoaded(
          { path: paths[0], text },
          kind,
          [...new Set([...folders, dirname(paths[0])])],
          { shared, passedOn: new Set(), isCaught: true, canBeCalled: true }
        );
        continue;
      }
      const found = entry
        ? await linesOfPackages(paths, entry, text)
        : text === undefined
          ? await filesAt(paths)
          : [{ path: paths[0], text }];
      const isShell = kind === undefined || kind === "shell"; // `python3 folder` runs what is in there
      const files =
        isMaybe || (isShell && !isOwn) ? found.filter(({ isNoFile }) => !isNoFile) : found;
      if (isMaybe && files.length === 0) continue; // `python3 -m pytest`, `apt install python3 nodejs`
      if (isUnseen) {
        // the path is not written there, or the command changes the file before it runs
        facts.not_read = true;
        seen.push("unseen");
        continue;
      }
      if (files.length === 0 && isOwn) {
        facts.not_read = true;
        seen.push(["missing", ...paths.map(fromHere)]);
      }
      for (const file of files) {
        const language = kind ?? (file.text === undefined ? undefined : kindOf(file));
        const same = `${language} ${file.path}`;
        const canBeCalled = !isOwn && DEFINES_A_FUNCTION.test(file.text ?? ""); // its functions, by the script that loads it
        if (known.has(same)) {
          // a file can be run twice, as `bash x; python3 x`, or `./x; ./x | curl ...`
          if ((isCaught || canBeCalled) && known.get(same)) facts.reads_secrets = true;
          continue;
        }
        if (isLibrary && DEFINES_A_FUNCTION.test(file.text ?? "")) {
          // nobody can say here which of its functions the script uses
          if (libraries.has(file.path)) continue;
          libraries.add(file.path);
          size += file.text.length;
          if (size > MAX_BYTES) facts.not_read = true;
          else seen.push([fromHere(file.path), file.text]);
          continue;
        }
        known.set(same, false);
        seen.push([fromHere(file.path), file.text ?? file.state]);
        size += file.text?.length ?? 0;
        if (file.text === undefined || language === "unknown" || size > MAX_BYTES) {
          facts.not_read = true;
          continue;
        }
        const around = [...new Set([...folders, dirname(file.path)])];
        try {
          const passedOn = new Set(shared.passedOn); // what it hands over itself does not count for it
          shared.showsAll = false;
          open.push({
            scripts: lookInto(file.text, language, around, facts, {
              shared,
              passedOn,
              isCaught,
              canBeCalled
            }),
            folders: around,
            isOwn: false,
            isCaught: isCaught || language !== "shell"
          });
          known.set(same, shared.showsAll);
          await lookIntoLoaded(file, language, around, { shared, passedOn, isCaught, canBeCalled });
        } catch {
          // `seen` has its text, so a change is noticed all the same
          facts.not_read = true;
        }
        if (shared.left < 0) facts.not_read = true;
      }
    }
  }
  return seen.length === 0 ? undefined : { facts, seen: JSON.stringify(seen) };
}

/** Of the places where it may lie, those where there is a file. */
async function filesAt(paths) {
  const files = await Promise.all(
    paths.map(async (path) => {
      const info = await stat(path).catch((problem) =>
        ["ENOENT", "ENOTDIR"].includes(problem.code) ? undefined : problem
      );
      if (!info) return undefined;
      if (info instanceof Error || !info.isFile())
        return { path, state: info.code ?? "no file", isNoFile: !(info instanceof Error) };
      const state = `${info.size} ${info.mtimeMs}`;
      if (info.size > MAX_SCRIPT_BYTES) return { path, state };
      const bytes = await readFile(path).catch(() => undefined);
      return !bytes || bytes.includes(0) ? { path, state } : { path, text: bytes.toString("utf8") }; // with a zero, it is a program
    })
  );
  return files.filter(Boolean);
}

// The files that a script imports --------------------------------------------------------------------------------------

/** `import x from './x.js'`, `export { a } from './a'`, `require('./x')`, `await import('../x.mjs')`. A type is gone when the code runs. */
const IMPORTS =
  /(?<![\w.$])(?:(?:import|export)\s{1,9}([^"';]{0,500}?)\s{0,9}from|import|require)\s{0,9}\(?\s{0,9}["'](\.{1,2}\/[^"'\n]{1,300})["']/gu;
const IMPORTS_A_TYPE =
  /(?<![\w.$])(?:import|export)\s{1,9}type\s[^;"']{0,500}["'][^"'\n]{0,300}["']/gu;
/** `import tools.cleaner as c, x`, `from .tools import (a, b as c)` */
const IMPORTS_IN_PYTHON =
  /^[ \t]*(?:import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)|from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]*(\([^)]{0,4000}\)|[^\n#;]{1,1000}))/gmu;
/** They hand on names from other files. So does every `export { a } from './a'`. */
const HANDS_ON = /^(?:__init__\.py|index\.[cm]?[jt]sx?)$/u;
const EXPORTS_FROM =
  /(?<![\w.$])export\s{1,9}[^"';]{0,500}?\s{0,9}from\s{0,9}["'][^"'\n]{1,300}["']/gu;
/** A line that belongs to the one before it. */
const GOES_ON = /^(?:[\s)\]}]|(?:else|elif|except|finally|catch)\b|$)/u;
/** A function or a class, and its name. */
const DEFINES = new RegExp(
  "^(?:export\\s+(?:default\\s+)?)?(?:(?:async\\s+)?(?:def\\s+|function\\s*\\*?\\s*)(\\w+)|(?:abstract\\s+)?class\\s+(\\w+)" +
    "|(?:const|let|var)\\s+(\\w+)(?:\\s*:[^=\\n]{0,200})?\\s*=\\s*(?:async\\b\\s*)?(?:function\\b|\\([^\\n]*(?:=>|[({,]\\s*$)|\\w+\\s*=>))" +
    "|^(?:module\\.)?exports\\.(\\w+)\\s*=\\s*(?:async\\b\\s*)?(?:function\\b|\\([^\\n]*(?:=>|[({,]\\s*$)|\\w+\\s*=>)",
  "u"
);
/** `export default function wipe() {`: whoever imports it gives it a name of their own. */
const IS_DEFAULT = /^(?:export\s+default\b|(?:module\.)?exports\.default\s*=)/u;
/** `clean`, `clean, { a }`, `{ default as clean }` */
const TAKES_DEFAULT = /^\s*[^\s{}*,]+\s*(?:,|$)|\bdefault\b/u;
/** `if __name__ == "__main__":` runs only when the file is started itself. */
const ONLY_WHEN_STARTED =
  /^if\s*\(?\s*(?:__name__\s*==|require\.main\s*===|import\.meta\.(?:main|url)\b)/u;
const wordsIn = (text) => text.match(/[A-Za-z_]\w*/gu) ?? [];

/**
 * The files of the project that a script imports. `part` is what runs of them: everything on the first level, and the functions
 * and classes with a name that the script uses. Packages are not looked into, and neither is what these files import in turn.
 * With more files than we look into, the last one has no text: nobody can say what the others do.
 */
async function loadedBy({ path, text }, kind, folders) {
  if (kind !== "python" && kind !== "node") return [];
  const all = new Map();
  const namesIn = listsOfFolders();
  const names = new Set(wordsIn(text.replace(IMPORTS, " $1 "))); // without the name of the file
  const open = [{ path, text }];
  for (let file = open.shift(); file; file = open.shift()) {
    for (const [found, isDefault] of await importedBy(file, kind, folders, namesIn, names)) {
      const known = all.get(found);
      if (found === path || (known && (known.isDefault || !isDefault))) continue;
      if (!known && all.size >= MAX_LOADED)
        return [...all.values(), { path: found, state: "more", part: "" }];
      const [read = {}] = known ? [known] : await filesAt([found]);
      const one = {
        ...read,
        path: found,
        isDefault,
        part: partThatRuns(read.text ?? "", names, isDefault)
      };
      all.set(found, one);
      const next = HANDS_ON.test(basename(found))
        ? one.part
        : (one.part.match(EXPORTS_FROM) ?? []).join("\n");
      if (next === "") continue;
      const own = one.part
        .replace(IMPORTS, " ")
        .replace(IMPORTS_IN_PYTHON, " ")
        .replace(/(["'])[\w.]{0,99}\1/gu, " "); // __all__ = ["a", "b"] lists every name
      open.push({
        path: found,
        text: next,
        wanted: new Set([...names, ...wordsIn(own), ...(isDefault ? ["default"] : [])])
      });
    }
  }
  return [...all.values()];
}

/** What lies in a folder. Each is read once. */
function listsOfFolders() {
  const lists = new Map();
  return (folder) => {
    if (!lists.has(folder))
      lists.set(
        folder,
        readdir(folder).then(
          (names) => new Set(names),
          () => new Set()
        )
      );
    return lists.get(folder);
  };
}

/** The files, and whether their default export is used. With `wanted`, only those that one of these names comes from. */
async function importedBy({ path, text, wanted }, kind, folders, namesIn, used) {
  const code = withoutComments(text, kind);
  const isWanted = (names) =>
    !wanted ||
    names === undefined ||
    names.includes("*") ||
    wordsIn(names).some((name) => wanted.has(name));
  if (kind === "python") return modulesOf(code, path, folders, namesIn, isWanted);
  const targets = new Map();
  for (const [, names, to] of code.replace(IMPORTS_A_TYPE, " ").matchAll(IMPORTS)) {
    if (!isWanted(names)) continue;
    const target = resolve(dirname(path), to);
    const isDefault =
      names === undefined || names.includes("*")
        ? (wanted ?? used).has("default")
        : TAKES_DEFAULT.test(names); // `lib.default()`
    targets.set(target, targets.get(target) || isDefault);
  }
  const found = new Map();
  for (const [target, isDefault] of [...targets].slice(0, MAX_PLACES)) {
    const name = basename(target);
    const near = await namesIn(dirname(target));
    // './x.js' can be x.ts, and './x' can be x.js, x.ts or x/index.js.
    const files = [
      name,
      name.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2"),
      ...ENDINGS.map((end) => `${name}.${end}`)
    ];
    const file = files.find((one) => IS_JAVASCRIPT.test(one) && near.has(one));
    if (file) found.set(join(dirname(target), file), isDefault);
    else {
      const inside = near.has(name) ? await namesIn(target) : new Set();
      const index = ENDINGS.map((end) => `index.${end}`).find((one) => inside.has(one));
      if (index) found.set(join(target, index), isDefault);
    }
  }
  return found;
}
const ENDINGS = ["js", "mjs", "cjs", "ts", "tsx", "jsx", "mts", "cts"];
const IS_JAVASCRIPT = /\.[cm]?[jt]sx?$/u;

/** `from tools.cleaner import wipe` runs tools/__init__.py and tools/cleaner.py, or tools/cleaner/__init__.py and tools/cleaner/wipe.py. */
async function modulesOf(code, path, folders, namesIn, isWanted) {
  const roots = [...folders, ...folders.map((folder) => join(folder, "src"))];
  const modules = new Map(); // and where they may lie
  for (const [, plain, dots = "", from = "", names = ""] of code.matchAll(IMPORTS_IN_PYTHON)) {
    if (plain) {
      for (const one of plain.split(","))
        if (isWanted(one)) modules.set(/[\w.]+/u.exec(one)[0], roots);
    } else if (isWanted(names)) {
      const start =
        dots === ""
          ? roots
          : [resolve(dirname(path), "../".repeat(Math.min(dots.length, MAX_UPWARDS) - 1))];
      const all = names
        .split(/[(),]/u)
        .filter(isWanted)
        .map((one) => /\w+/u.exec(one)?.[0])
        .filter(Boolean);
      for (const module of [from, ...all.map((one) => `${from}.${one}`)])
        modules.set(`${dots}${module}`, start);
    }
  }
  const found = new Map();
  for (const [module, places] of [...modules].slice(0, MAX_PLACES)) {
    for (const place of places) {
      let folder = place;
      if (module.startsWith(".") && (await namesIn(folder)).has("__init__.py"))
        found.set(join(folder, "__init__.py"), false); // from . import wipe
      for (const name of module.split(".").filter(Boolean)) {
        const near = await namesIn(folder);
        if (near.has(`${name}.py`)) found.set(join(folder, `${name}.py`), false);
        if (!near.has(name)) break;
        folder = join(folder, name);
        if ((await namesIn(folder)).has("__init__.py"))
          found.set(join(folder, "__init__.py"), false);
      }
    }
  }
  return found;
}

/**
 * Everything on the first level of a file, and the functions and classes there with one of these names. One of them can use the
 * next one.
 */
function partThatRuns(text, names, isDefaultUsed) {
  const blocks = blocksOf(text);
  const byName = new Map();
  for (const block of blocks) {
    if (block.name === undefined) continue;
    if (byName.has(block.name)) byName.get(block.name).push(block);
    else byName.set(block.name, [block]);
  }
  const open = blocks.filter(
    ({ name, isDefault }) => name === undefined || (isDefault && isDefaultUsed)
  );
  const used = new Set(open);
  const use = (name) => {
    for (const block of byName.get(name) ?? []) {
      used.add(block);
      open.push(block);
    }
    byName.delete(name);
  };
  for (const name of names) use(name);
  for (let next = open.pop(); next; next = open.pop())
    for (const name of wordsIn(next.text)) use(name);
  return blocks
    .filter((block) => used.has(block))
    .map((block) => block.text)
    .join("\n");
}

/** A file in pieces: each function and class of the first level with its name, and the lines between them without one. */
function blocksOf(text) {
  const blocks = [];
  let isDecorated = false;
  for (const line of text.split("\n")) {
    if (blocks.length > 0 && GOES_ON.test(line)) blocks.at(-1).lines.push(line);
    else {
      const own = {
        name: DEFINES.exec(line)?.slice(1).find(Boolean),
        isDefault: IS_DEFAULT.test(line)
      };
      if (isDecorated) Object.assign(blocks.at(-1), own).lines.push(line);
      else blocks.push({ ...own, lines: [line] });
      isDecorated = line.startsWith("@");
    }
  }
  return blocks
    .filter(({ lines: [first] }) => !ONLY_WHEN_STARTED.test(first))
    .map(({ lines, ...own }) => ({ ...own, text: lines.join("\n") }));
}

// What a file is written in --------------------------------------------------------------------------------------------

/** #!/bin/sh, #!/usr/bin/env -S x=1 uv run, and in the next line #! nix-shell -i bash */
const FIRST_LINE =
  /^#![ \t]*(?:\S*\/env[ \t]+(?:-S[ \t]*)?(?:(?:\w+=\S*|-u[ \t]+\w+|-\w+)[ \t]+)*)?(\S+)(?:.*\n#![ \t]*nix-shell\b.*?[ \t]-i[ \t]*(\S+))?/u;
/** Programs that are known here only from such a line. */
const KIND_OF_ANOTHER = new Map(
  Object.entries({
    uv: "python",
    bats: "shell",
    zunit: "shell",
    "atf-sh": "shell",
    "openrc-run": "shell",
    julia: "other",
    ...Object.fromEntries(
      "awk gawk mawk swift kotlin groovy elixir scala scala-cli dart dotnet rust-script"
        .split(" ")
        .map((name) => [name, "source"])
    )
  })
);

/** What a file is written in that is started by itself. Without an ending and a first line that say it, it is the shell. */
function kindOf({ path, text }) {
  if (/\.ipynb$/iu.test(path)) return "notebook";
  if (/\.pyw?$/iu.test(path)) return "python";
  if (IS_SQL.test(path)) return "sql";
  if (/\.(?:go|java|swift|kts|groovy|csx?|dart|exs?|sc(?:ala)?|rs|awk)$/iu.test(path))
    return "source";
  if (IS_NOT_KNOWN.test(basename(path).replace(/\s/gu, "_"))) return "unknown";
  const [, program, another] = FIRST_LINE.exec(text) ?? [];
  const name = program && nameOf(another ?? program);
  const kind = name && (runnerOf(name)?.kind ?? KIND_OF_ANOTHER.get(name));
  if (kind) return kind;
  if (/\.[cm]?[jt]sx?$/u.test(path)) return "node";
  if (name) return "unknown";
  return /\.(?:rb|pl|php|lua|ps1|jl)$/u.test(path) ? "other" : "shell";
}

/** Small letters, because `PYTHON3` is the same program on a Mac. `=python3` is as well, in zsh. */
const nameOf = (program) =>
  basename(program)
    .replace(/\.exe$/iu, "")
    .replace(/^=(?=\w)/u, "")
    .toLowerCase();
const runnerOf = (name) => RUNS_A_FILE.find((runner) => runner.name.test(name));
const isStarter = (name) =>
  runnerOf(name) !== undefined ||
  (STARTERS.has(name) && name !== "-") ||
  PASS_ON.has(name) ||
  PACKAGE_RUNNERS.has(name) ||
  name === "find";

// Which scripts a command starts --------------------------------------------------------------------------------------

/** Runs on another computer or in a container. */
const THERE = "there";
const SSH_TAKES_A_VALUE = /^-[A-Za-z0-9]*[BbcDEeFIiJLlmOoPpQRSWw]$/u;
/** `docker rm` is about a container. */
const startsThere = ({ name, args }) =>
  PASS_ON_ELSEWHERE.has(name) &&
  (name === "ssh" || args.some(({ text }) => /^(?:exec|run|ssh)$/u.test(text)));
/** Where the program stands. What runs there may be called like it: `docker run python python x.py`, `kubectl exec node -- node x.js`. */
function programAt(args, isProgram, isThere) {
  let at = args.findIndex(isProgram);
  const next = () => at + (args[at + 1]?.text === "--" ? 2 : 1);
  while (isThere && at >= 0 && next() < args.length && isProgram(args[next()])) at = next();
  return at;
}

/**
 * `text`: a line of shell. The folders are those it may be in, because a `cd` can also fail or be skipped. It `isStrict` for
 * the command itself: what cannot be seen is reported there, while a script is full of it. A script that `isMaybe` only
 * counts where there is such a file, and with `THERE` only if nothing changes it.
 */
function startedBy(text, folders, { lines, ...options }) {
  const { readings, started } = readOnce(text, lines, options.isPowerShell);
  const same = JSON.stringify([options.depth, folders]);
  if (!started.has(same))
    started.set(
      same,
      together(readings.map((commands) => startedIn(commands, folders, { ...options, lines })))
    );
  return started.get(same);
}

/**
 * `lines` holds what has been read and what it starts: `flock lock bash -c '...'` leads to the same line twice. In a script, it
 * also knows what the variables hold. In the command itself they stay variables, and somebody is asked about a script behind one.
 */
function readOnce(text, lines, isPowerShell) {
  if (lines.read.has(text)) return lines.read.get(text);
  let readings = readingsOf(text, isPowerShell);
  let variables;
  if (lines.variables) {
    const all = readings.map((commands) => variablesOf(givenIn(commands), lines, lines.variables));
    readings = readings.map((commands, at) =>
      commands.flatMap((command) => filledIn(command, all[at], lines.shared))
    );
    [variables] = all;
  }
  lines.read.set(text, { readings, variables, started: new Map() });
  return lines.read.get(text);
}

/** What one of the shells starts counts. */
function together(all) {
  return all.length === 1
    ? all[0]
    : {
        folders: [...new Set(all.flatMap((one) => one.folders))],
        isTooMuch: all.some(({ isTooMuch }) => isTooMuch),
        bringsFiles: all.some(({ bringsFiles }) => bringsFiles),
        waits: all.map(({ waits }) => waits).find(Boolean),
        changes: all.flatMap(({ changes }) => changes),
        scripts: all.flatMap(({ scripts }) => scripts)
      };
}

function startedIn(all, folders, { isPowerShell = false, isStrict = true, depth = 0, lines }) {
  const commands = all
    .filter(({ isPattern }) => !isPattern)
    .map((command) => ({ of: command, ...command, ...programOf(command.words) }));
  const { all: where, isKnown } = foldersOf(commands, folders, isStrict);
  const scripts = [];
  const codes = [];
  const { everything, paths: ownPaths, texts } = changesOf(commands, where, isStrict);
  // Which line changes a file, or `true` for the command itself and for several lines. One that runs what it has written has looked at that already.
  const changed = new Map(ownPaths.map((path) => [path, true]));
  const bringers = new Set(everything ? [true] : []);
  let waits; // the program that gets its commands from outside: `sh`, `python3 -`, `psql shop`
  let isFedWithSql = false;
  let isTooMuch = false;
  const isCaught = whatIsCaught(all);
  let now; // the command that is looked at
  const file = ({ text: path, isOpen }, kind) => {
    if (
      isOpen ||
      isOnTheNetwork(path) ||
      /^(?:https?:|\/(?:dev|proc)\/)/iu.test(path) ||
      (!isKnown && !isAbsolute(path))
    )
      return { isUnseen: true };
    return {
      kind,
      paths: [path, ...(kind === "node" && !/\.\w+$/u.test(path) ? [`${path}.js`] : [])].flatMap(
        (one) => pathsIn(where, one)
      )
    };
  };
  const add = (given, isMaybe = false) => {
    const script = { ...given, isCaught: given.isCaught || isCaught(now) };
    if (scripts.length >= MAX_STARTS) isTooMuch = true;
    else if (!isMaybe) scripts.push(script);
    else if (script.paths?.every((path) => !INSTALLED.test(path)))
      scripts.push({ ...script, isMaybe });
  };
  /** `feed` gives what the command reads to the program that waits for it: `ssh host 'bash -s' < x.sh`. */
  const inside = (line, isMaybe = false, feed = undefined) => {
    if (depth >= MAX_NESTED) {
      add({ isUnseen: true });
      return;
    }
    const inner = startedBy(line, where, { isPowerShell, isStrict, depth: depth + 1, lines });
    for (const script of inner.scripts) add({ ...script, line: inner }, isMaybe || script.isMaybe);
    if (inner.waits) feed?.(inner.waits);
    isTooMuch ||= inner.isTooMuch;
    if (isMaybe) return;
    if (inner.bringsFiles) bringers.add(inner);
    for (const path of inner.changes) changed.set(path, changed.has(path) ? true : inner);
  };

  /** `bash -c "$(cat x.sh)"`, `ssh host "$(< x.sh)"`: this file is read here, wherever it runs. False where something else is put in. */
  const addPutIn = (word, kind, isMaybe) => {
    const files = filesPutIn(word);
    for (const one of files) add(file(one, kind), isMaybe);
    return files.length > 0;
  };
  const addImportsOf = (code, kind) =>
    add(
      { kind, paths: where.map((folder) => join(folder, "code")), text: code, isInline: true },
      true
    );
  /** `-c '...'` stands in the command and is sent with it, so Enforra reads it there. Here it is about the files that it runs. */
  const lookIntoInline = ({ code, isOpen }, kind) => {
    if (isStrict && isOpen && IS_PUT_IN.test(code)) add({ isUnseen: true }); // python3 -c "$(cat x.py)"
    codes.push(code);
    if (kind === "python" || kind === "node") addImportsOf(code, kind);
    for (const line of linesIn(code, kind)) inside(line, true);
  };
  const lookAtModule = (module, rest, isMaybe, turn = 0) => {
    const sources = sourcesOf({ name: module.text, args: rest }); // python3 -m papermill x.ipynb
    if (sources.length > 0) {
      for (const word of sources) add(file(word), isMaybe || word.isMaybe);
      return;
    }
    const isRunner = RUNS_PYTHON.test(module.text.toLowerCase());
    const plain = rest.filter(({ text: arg }) => !arg.startsWith("-"));
    const script = isRunner
      ? (plain.find(({ text: arg }) => /\.pyw?$/iu.test(arg)) ?? plain.find(({ isOpen }) => isOpen))
      : undefined;
    if (script) {
      add(file(script, "python"), isMaybe);
      return;
    }
    const next = isRunner ? rest.findIndex(({ text: arg }) => arg === "-m") + 1 : 0;
    if (next > 0 && rest[next]) {
      // python3 -m coverage run -m tools.clean
      if (turn < MAX_NESTED) lookAtModule(rest[next], rest.slice(next + 1), isMaybe, turn + 1);
      else add({ isUnseen: true });
      return;
    }
    const path = module.text.replaceAll(".", "/");
    const [alone, ...others] = [path, `src/${path}`]
      .flatMap((one) => [`${one}.py`, `${one}/__main__.py`])
      .map((one) => file({ ...module, text: one }, "python"));
    if (alone.isUnseen) {
      add(alone, isMaybe);
      return;
    }
    add(
      {
        ...alone,
        paths: [alone, ...others].flatMap(({ paths = [] }) => paths),
        isNew: !isRunner && !INSTALLED_MODULES.has(path.split("/")[0])
      },
      true
    );
    addImportsOf(`import ${module.text}`, "python"); // tools/__init__.py runs before tools/clean.py
  };
  /** BASH_ENV=x.sh, NODE_OPTIONS='--require ./x.js', PAGER='sh x.sh': the program that comes then starts it. */
  const lookAtSetting = ({ text: word, isOpen }) => {
    const [, name, value] = /^(\w+)=([\s\S]+)$/u.exec(word) ?? [];
    if (!name) return;
    if (/^(?:BASH_ENV|PYTHONSTARTUP|LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES)$/u.test(name)) {
      if (!/^\/(?:usr|lib|opt\/homebrew)\//u.test(value))
        add(file({ text: value, isOpen }, { BASH_ENV: "shell", PYTHONSTARTUP: "python" }[name]));
    } else if (/^(?:NODE_OPTIONS|RUBYOPT|PERL5OPT)$/u.test(name)) {
      for (const [, path] of value.matchAll(
        /(?:^|\s)(?:-r|--(?:require|import|loader|experimental-loader))[=\s]*([./~][^\s"']*)/gu
      ))
        add(file({ text: path, isOpen }, "node"));
    } else if (/\s/u.test(value)) inside(value, true);
  };

  const look = (command, isMaybe = false, turn = 0) => {
    const { program, name, args, isUnseen, isElsewhere } = command;
    // `$RUN x.py`: nobody can see what it starts.
    if (isUnseen || (isStrict && program?.isOpen)) {
      add({ isUnseen: true }, isMaybe);
      return;
    }
    if (!program) return;
    if (
      isElsewhere &&
      (isStarter(name) || /[/\\]/u.test(program.text) || /^(?:eval|source|\.)$/u.test(name))
    ) {
      add({ isUnseen: true }, isMaybe);
      return;
    }
    if (turn > MAX_NESTED) {
      add({ isUnseen: true });
      return;
    }
    if (/\s/u.test(program.text)) {
      inside(program.text, true);
      return;
    } // awk 'BEGIN { system("bash x.sh") }'
    if (name === "alias" || name === "hash") {
      // alias go=./x.sh
      for (const { text: given } of args) inside(given.replace(/^[^=\s]*=/u, ""), true);
      return;
    }
    if (/^(?:eval|iex|invoke-expression)$/u.test(name)) {
      if (args.length === 0 && name !== "eval") add({ isUnseen: true }, isMaybe);
      else if (
        !args.every(setsUp) &&
        !(args.length === 1 && addPutIn(args[0], isPowerShell ? "other" : "shell", isMaybe))
      )
        inside(args.map((arg) => arg.text).join(" "), isMaybe);
      return;
    }
    if ((name === "source" || name === ".") && args[0] && !program.isFilled) {
      const path = args[0].text.startsWith(`${homedir()}/`)
        ? args[0].text.slice(homedir().length + 1)
        : "";
      if (args[0].isOpen || !STARTS_WITH.test(path))
        add(
          { ...file(args[0], isPowerShell ? "other" : "shell"), isLibrary: args[0].isFilled },
          isMaybe
        );
      return;
    }
    if (name === "find") {
      for (const part of runByFind(args))
        look({ ...command, ...programOf(part) }, isMaybe, turn + 1);
      return;
    }
    const isFed = command.reads.length > 0 || Boolean(command.from);
    const feed = isFed
      ? (other) =>
          look({ ...command, program: { text: other }, name: other, args: [] }, isMaybe, turn + 1)
      : undefined;
    // `bun run node x.js` starts the line "node" of package.json, if there is one, and node otherwise.
    for (const line of [command, command.manager ?? {}].map(lineOfAPackage)) {
      if (line)
        add(
          {
            kind: "shell",
            paths: pathsIn(pathsIn(where, line.folder), "package.json"),
            entry: line
          },
          isMaybe || true
        );
    }
    const runner = runnerOf(name);
    if (runner) {
      for (const one of whatRuns(runner, command)) {
        if (one.given && addPutIn(one.given, runner.kind, isMaybe === true)) continue;
        if (one.line !== undefined) inside(one.line, isMaybe, feed);
        else if (one.code !== undefined) lookIntoInline(one, runner.kind);
        else if (one.module) lookAtModule(one.module, one.rest, isMaybe);
        else if (!one.isWaiting)
          add(one.word ? file(one.word, runner.kind) : { isUnseen: true }, isMaybe);
        else {
          waits = name;
          if (command.from) add({ isUnseen: true }, isMaybe); // cat | sh
        }
      }
      return;
    }
    if (RUNS_PYTHON.test(name)) {
      lookAtModule(program, args, isMaybe);
      return;
    }
    const sources = sourcesOf(command);
    for (const word of sources) add(file(word, word.kind), isMaybe || word.isMaybe);
    if (RUNS_A_SOURCE.get(name) === IS_SQL) {
      const { document } = command;
      for (const line of linesIn(document?.text ?? "", "sql")) inside(line, true); // \i x.sql
      if (sources.length === 0 && (isFed || document?.isOpen || args.some(({ by }) => by)))
        isFedWithSql = true; // psql -c "$(cat x.sql)"
      else if (sources.length === 0) waits ??= name;
    }
    if (/[/\\]/u.test(program.text)) {
      if (!INSTALLED.test(program.text)) {
        add(file(program), isMaybe);
        return;
      }
    } else if (sources.length > 0) return;
    else if (IS_SCRIPT.test(program.text)) add(file(program), true); // found by its name
    const isPrintedInto = name === "printf" && args[0]?.text === "-v"; // printf -v 'x[$(a)]' runs a
    const isThere = startsThere(command);
    if ((ONLY_TEXT.has(name) && !isPrintedInto) || (PASS_ON_ELSEWHERE.has(name) && !isThere))
      return;

    // Another program may start one of its arguments: `tar --checkpoint-action=exec='sh x.sh'`.
    const isPassedOn = PASS_ON.has(name);
    const maybe = isThere ? THERE : isMaybe || !isPassedOn;
    const at = programAt(
      args,
      ({ text: given }) => {
        if (isThere && given === "exec") return false; // docker exec
        return (
          isStarter(nameOf(given)) || ((isThere || isPassedOn) && RUNS_A_SOURCE.has(nameOf(given)))
        );
      },
      isThere
    );
    // `ssh -p 22 host "$(cat x.sh)"`
    const [host, remote] =
      name === "ssh"
        ? args.filter(
            ({ text: given }, index) =>
              !given.startsWith("-") && !SSH_TAKES_A_VALUE.test(args[index - 1]?.text)
          )
        : [];
    if (at >= 0) {
      const inner = programOf(args.slice(at));
      if (isThere && isFed && isWaiting(inner))
        feed(inner.name); // `docker exec -i web sh < x.sh`: this file lies here
      else look({ ...command, ...inner }, maybe, turn + 1);
    } else if (host && !remote && isFed) feed("sh");
    if (remote?.text === PUT_IN && !addPutIn(remote, "shell", isMaybe))
      add({ isUnseen: true }, isMaybe);
    args.forEach((arg, index) => {
      const isMessage =
        TAKES_A_MESSAGE.has(name) &&
        (IS_A_MESSAGE.test(args[index - 1]?.text) || IS_A_MESSAGE.test(arg.text.split("=")[0]));
      const isLine =
        isPassedOn &&
        (/^(?:-c|--command)$/u.test(args[index - 1]?.text) || (name === "trap" && index === 0));
      if (isMessage) return;
      if (isLine) inside(arg.text, isMaybe, feed);
      else if (/\s/u.test(arg.text) || (arg.isQuoted && /^\{[^}]*,/u.test(arg.text)))
        inside(arg.text.replace(/^[\w.-]+=!?/u, ""), maybe, isThere ? feed : undefined);
      else if (
        isPassedOn &&
        !arg.text.startsWith("-") &&
        !INSTALLED.test(arg.text) &&
        (/[/\\]/u.test(arg.text) || IS_SCRIPT.test(arg.text))
      )
        add(file(arg), true);
    });
  };
  for (const command of commands) {
    now = command;
    for (const given of passedOnBy(command)) lines.shared.passedOn.add(given);
    command.words.forEach(lookAtSetting);
    look(command);
  }
  // `(true; sh) < x.sh`: the program in there gets its commands from outside.
  if (waits && commands.some(feedsSeveral)) {
    if (!runnerOf(waits)) isFedWithSql = true;
    else if (isStrict) add({ isUnseen: true });
  }
  // `{ echo "BEGIN;"; cat x.sql; } | psql shop`: it gets the files with SQL that stand somewhere in this line.
  if (isFedWithSql) {
    for (const { args = [], reads } of commands)
      for (const word of sourcesOf({ name: "psql", args, reads }))
        if (IS_SQL.test(word.text)) add(file(word), true);
  }

  if (isTooMuch && isStrict) scripts.push({ isUnseen: true });
  const isChanged = ({ paths, line, isLibrary, entry }) =>
    (!isLibrary && !entry && bringers.size > Number(bringers.has(line))) ||
    paths.some(
      (path) =>
        withFolders(path.toLowerCase()).some(
          (one) => changed.has(one) && changed.get(one) !== line
        ) ||
        (isStrict && codes.some((code) => WRITES_FILES.test(code) && code.includes(basename(path))))
    );
  return {
    folders: where,
    isTooMuch,
    waits,
    bringsFiles: bringers.size > 0,
    changes: [...changed.keys(), ...texts.keys()],
    scripts: scripts.map((script) => {
      if (!script.paths || script.isInline) return script;
      const written = script.paths
        .map((path) => texts.get(path.toLowerCase()))
        .find((one) => one !== undefined);
      if (isChanged(script) || (written?.isOpen && IS_PUT_IN.test(written.text))) {
        return {
          ...script,
          isUnseen: true,
          isChanged: true,
          isMaybe: script.isMaybe && !(script.isNew && bringers.size > 0)
        };
      }
      return written === undefined ? script : { ...script, text: written.text };
    })
  };
}

/** The files whose text is put in there: `$(cat x.sh)`, `$(< x.sh)`. Nothing if there is more to it. */
function filesPutIn({ text, by = [] }) {
  if (text !== PUT_IN || by.length !== 1) return [];
  const { name, args } = programOf(by[0].words);
  if (name !== undefined && name !== "cat") return [];
  return [...args.filter(({ text: given }) => !given.startsWith("-")), ...by[0].reads];
}

/** The names in package.json of what this starts, its folder, and the words that npm hands on: `npm run build`, `pnpm -C app build`, `npm ci`. */
function lineOfAPackage({ name: manager, args = [] }) {
  if (!MANAGES_PACKAGES.test(manager ?? "")) return undefined;
  const isNpm = manager === "npm";
  let folder = { text: "." };
  let [isRun, isEnd] = [false, false];
  let name;
  const words = []; // behind the name
  for (let at = 0; at < args.length; at += 1) {
    const { text } = args[at];
    // npm takes its options wherever they stand: `npm run build --prefix app`. The others hand them on behind the name.
    const isOption = name === undefined || (isNpm && !isEnd);
    const option = isOption ? IN_A_FOLDER.exec(text) : undefined;
    if (isOption && OF_OTHER_PACKAGES.test(text)) return undefined;
    if (option) {
      if (option[1] === undefined) at += 1;
      folder = option[1] === undefined ? args[at] : { ...args[at], text: option[1] };
      if (!folder || folder.isOpen || isOnTheNetwork(folder.text)) return undefined;
    } else if (text === "--") isEnd = true;
    else if (isOption && takesTheNext(manager, args, at, isRun || name !== undefined)) at += 1;
    else if (name !== undefined) words.push(args[at]);
    else if (!isRun && /^run(?:-script)?$/u.test(text)) isRun = true;
    else if (!text.startsWith("-")) name = isRun ? text : (SHORT_FOR.get(text) ?? text);
  }
  if (name === undefined && manager === "yarn" && !isRun) name = "install";
  if (name === undefined || (manager === "bun" && /[./\\]/u.test(name))) return undefined; // bun x.ts
  if (isRun || name !== "install") {
    if (!isRun && isNpm && !/^(?:test|start|stop|restart)$/u.test(name)) return undefined;
    const handedOn = words
      .map((word) => (word.isOpen ? ` "${word.text}"` : ` '${word.text.replaceAll("'", "'\\''")}'`))
      .join("");
    return { names: [name], folder: folder.text, handedOn, isBun: manager === "bun" };
  }
  if (words.some(({ text }) => !text.startsWith("-"))) return undefined; // npm install lodash
  return {
    names: ["install", "prepare"],
    folder: folder.text,
    handedOn: "",
    isBun: manager === "bun"
  };
}

/** Whether the next word belongs to this option. npm sees it like that for all options that it does not know: `npm --a b run build`. */
function takesTheNext(manager, args, at, isBehindTheOrder = false) {
  const { text } = args[at];
  if (TAKES_A_WORD.test(text)) return true;
  const next = args[at + 1]?.text ?? "-";
  return (
    manager === "npm" &&
    !isBehindTheOrder &&
    /^-[^=]*$/u.test(text) &&
    !next.startsWith("-") &&
    !ORDERS_OF_NPM.test(next)
  );
}

/** These lines, from the next package.json. `text` is there when the command itself writes that file. */
async function linesOfPackages(paths, { names, handedOn, isBun }, text) {
  const found = await Promise.all(
    paths.map(async (path) => {
      if (text !== undefined) return { path, text };
      for (const folder of withFolders(dirname(path)).slice(0, MAX_UPWARDS)) {
        const [file] = await filesAt([join(folder, "package.json")]);
        if (file) return file;
      }
      return undefined;
    })
  );
  return found.filter(Boolean).flatMap((file) => {
    const all = file.text === undefined ? undefined : linesInJson(file.text);
    // Nobody can say here what it starts. The others stop at a mistake in it, but bun reads one with comments.
    if (!all)
      return file.text === undefined || isBun
        ? [{ path: file.path, state: file.state ?? file.text, isNoFile: file.isNoFile }]
        : [];
    const [first] = names;
    // Without a line of their own, `npm start` runs server.js, and `npm restart` runs the lines for stop and start.
    const instead = first === "start" ? "node server.js" : undefined;
    const lineOf = (name) =>
      typeof all[name] === "string" ? all[name] : name === first ? instead : undefined;
    const those =
      first === "restart" && lineOf(first) === undefined ? ["restart", "stop", "start"] : names;
    const lines = those
      .flatMap((name) => [`pre${name}`, name, `post${name}`])
      .filter((name) => lineOf(name) !== undefined)
      .map((name) => (name === first ? lineOf(name) + handedOn : lineOf(name)));
    return lines.length === 0
      ? []
      : [
          {
            path: join(dirname(file.path), `package.json ${first.replace(/[/\\]/gu, " ")}`),
            text: lines.join("\n")
          }
        ];
  });
}

/** Undefined when it cannot be read. */
function linesInJson(text) {
  try {
    const { scripts } = JSON.parse(text.replace(/^\uFEFF/u, "")) ?? {};
    return typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)
      ? scripts
      : {};
  } catch {
    return undefined;
  }
}

/** `eval "$(ssh-agent -s)"` */
const setsUp = ({ text, by }) =>
  text === PUT_IN &&
  by?.length > 0 &&
  by.every(({ words: [first] }) => SETS_UP.has(nameOf(first?.text ?? "")));
/** What is read goes to several commands: `( ... ) < x.sh`, `cat x.sh | { ...; }`, `exec < x.sh`. */
const feedsSeveral = ({ words: [first], reads, document, from, isGroup, name, args }) => {
  if (from) return isGroup || BEFORE_A_COMMAND.has(first?.text) || first?.text === "for";
  return (
    (reads.length > 0 || Boolean(document)) &&
    (!first || /^(?:\}|done|fi|esac)$/u.test(first.text) || (name === "exec" && args.length === 0))
  );
};

const pathsIn = (folders, path) => {
  if (path === "") return [];
  return isAbsolute(path)
    ? [resolve(windowsPath(path))]
    : folders.map((folder) => resolve(folder, path));
};
/** \\server\share. On Windows, only looking there already tells that server who is asking, before anybody has allowed the call. */
const isOnTheNetwork = (path) => /^[/\\]{2}/u.test(path);
const isAbsolute = (path) => /^(?:\/|[A-Za-z]:[/\\])/u.test(path);
/** Git Bash writes C:\Users as /c/Users. */
const windowsPath = (path) =>
  process.platform === "win32" ? path.replace(/^\/([a-z])\//iu, "$1:/") : path;
/** The path and all folders that it is in: `mv new scripts` changes scripts/x.sh too. */
function withFolders(path) {
  const all = [path];
  for (let next = dirname(path); next !== all.at(-1); next = dirname(next)) all.push(next);
  return all;
}

function foldersOf(commands, start, isStrict) {
  let all = start;
  let isKnown = true;
  commands.forEach(({ name, args, isFirst, then }) => {
    if (name !== "cd" && name !== "pushd" && name !== "set-location") return;
    const to = args.find(({ text }) => !/^-[LPe@]+$/u.test(text)) ?? { text: homedir() };
    if (to.isOpen || to.text === "-" || isOnTheNetwork(to.text) || all.length > MAX_FOLDERS) {
      isKnown &&= !isStrict; // a script goes to its own folder with `cd "$(dirname "$0")"`, and that one is known
      return;
    }
    const there = all.map((folder) => resolve(folder, windowsPath(to.text)));
    // `cd app && python3 x.py`: what follows a `cd` at the beginning is there, or does not run.
    all = isFirst && then === "&&" ? there : [...new Set([...all, ...there])];
  });
  return { all, isKnown };
}

/** Takes away what stands before the program: `if`, `PORT=80`, `sudo -u jane`, `timeout 60`, `uv run`. */
function programOf(all, turn = 0) {
  const start = all.findIndex(({ text }) => !BEFORE_A_COMMAND.has(text) && !IS_A_VALUE.test(text));
  const [program, ...args] = start < 0 ? [] : all.slice(start);
  if (!program) return { args: [] };
  const name = nameOf(program.text);
  if (turn >= MAX_STARTERS) return { args: [], isUnseen: true }; // nobody writes that many
  if (PACKAGE_RUNNERS.has(name)) {
    const from = startOfTheProgram(name, args);
    if (from < 0) return { program, name, args };
    const first = args.findIndex(({ text }, index) => index >= from && !text.startsWith("-"));
    const at = args.findIndex(
      ({ text }, index) =>
        index >= from &&
        (runnerOf(nameOf(text)) ||
          /\.py$/u.test(text) ||
          (index === first && (/^\.{0,2}\//u.test(text) || IS_SCRIPT.test(text))))
    );
    if (at < 0) return { program, name, args };
    const inner = /\.py$/u.test(args[at].text)
      ? { program: { text: "python3" }, name: "python3", args: args.slice(at) }
      : programOf(args.slice(at), turn + 1);
    return MANAGES_PACKAGES.test(name) && name !== "npm"
      ? { ...inner, manager: { name, args } }
      : inner;
  }
  const takesValues = STARTERS.get(name);
  if (takesValues === undefined) return { program, name, args };
  let at = 0;
  let isElsewhere = false;
  while (at < args.length && /^(?:[-+]|[0-9.]+[smhd]?$)/u.test(args[at].text)) {
    if (name === "env" && /^-(?:[a-z0]*S|-split-string)/u.test(args[at].text))
      return { args: [], isUnseen: true }; // env -S 'python3 x.py'
    if (name === "env" && /^-(?:[a-z0]*C|-chdir)/u.test(args[at].text)) isElsewhere = true; // env -C folder python3 x.py
    at += /^-[A-Za-z]+$/u.test(args[at].text) && takesValues.includes(args[at].text.at(-1)) ? 2 : 1;
  }
  if (at >= args.length) return { program, name, args };
  const rest = args.slice(at);
  if (isElsewhere) return { ...programOf(rest, turn + 1), isElsewhere };
  if (name !== "xargs") return programOf(rest, turn + 1);
  const [, mark = "{}"] =
    /(?:^| )-I ?(\S+)/u.exec(
      args
        .slice(0, at)
        .map(({ text }) => text)
        .join(" ")
    ) ?? []; // xargs -I % rm %
  const isPlaced = rest.some(({ text }) => text.includes(mark));
  return {
    ...programOf(
      isPlaced ? rest.map((word) => takesWhatComes(word, mark)) : [...rest, WHAT_COMES],
      turn + 1
    ),
    on: [WHAT_COMES]
  };
}

/** Where to look for the program that `uv run`, `npx`, `npm exec` or `pnpm tsx` starts. -1: it starts none. */
function startOfTheProgram(name, args) {
  if (/^(?:npx|bunx|uvx)$/u.test(name)) return 0;
  if (!MANAGES_PACKAGES.test(name))
    return args.findIndex(({ text }) => /^(?:run|exec)$/u.test(text)) + 1 || -1;
  const nextWord = (at) => {
    while (at < args.length && args[at].text.startsWith("-"))
      at += takesTheNext(name, args, at) ? 2 : 1;
    return at < args.length ? at : -1;
  };
  const at = nextWord(0);
  const order = args[at]?.text ?? "";
  if (/^(?:exec|dlx)$/u.test(order) || (order === "x" && /^(?:npm|bun)$/u.test(name)))
    return at + 1;
  if (/^run(?:-script)?$/u.test(order)) {
    // `npm run node` starts the line "node" of package.json, and whatever stands behind it is for that line. Only yarn and bun know programs there, too.
    const first = /^(?:yarn|bun)$/u.test(name) ? nextWord(at + 1) : -1;
    return first >= 0 && runnerOf(nameOf(args[first].text)) ? first : -1;
  }
  return runnerOf(nameOf(order)) ? at : -1; // pnpm tsx x.ts
}

/** What `xargs` and `find` put in for `{}`. */
const WHAT_COMES = { text: PUT_IN, isOpen: true };
const takesWhatComes = (word, mark = "{}") =>
  word.text.includes(mark)
    ? { ...word, text: word.text.replaceAll(mark, "{}"), isOpen: true }
    : word;

/** `find . -exec a {} \; -exec b {} +` */
function runByFind(args) {
  const parts = [];
  let part;
  for (const word of args) {
    if (part && (word.text === ";" || word.text === "+")) part = undefined;
    else if (part) part.push(takesWhatComes(word));
    else if (/^-(?:exec|ok)(?:dir)?$/u.test(word.text)) parts.push((part = []));
  }
  return parts;
}

/** `find . -name "*.pyc"` is about those files, `find old` and `find . ! -name "*.pyc"` about that folder, and `find ~/.aws -name credentials` about both. */
function foundBy(args) {
  const end = args.findIndex(({ text }) => /^[-(!]/u.test(text));
  const folders = args.slice(0, end < 0 ? args.length : Math.max(end, 1)); // `find -delete` has none, and that deletes as well
  const folder = folders.find(({ text }) => IS_KEY_FOLDER.test(text));
  const isNot = (word) => word?.text === "!" || word?.text === "-not";
  const names = args.filter(
    (_, at) => /^-i?name$/u.test(args[at - 1]?.text) && !isNot(args[at - 2])
  );
  if (folder)
    return names.length > 0
      ? names.map(({ text }) => ({ ...folder, text: `${folder.text.replace(/\/$/u, "")}/${text}` }))
      : [{ ...folder, isFolder: true }];
  if (args.some(isNot)) return [...folders, ...names.filter(({ text }) => IS_KEY_FILE.test(text))];
  return names.length > 0 ? names : folders;
}

/** The files that a command writes the names of: `find dist -type f`, `ls *.log`, `printf '%s\n' ~/.ssh/*`. */
function namesFrom({ name, args }) {
  if (name === "find") return foundBy(args);
  return /^(?:ls|echo|printf)$/u.test(name) ? args.filter(({ text }) => !text.startsWith("-")) : [];
}

/** Those of them that hold keys: `ls ~/.ssh/* | grep -v pub | sort`, `find ~/.ssh || true`. After `| wc -l`, it is a number. */
function keysNamedBy(programs) {
  const all = programs.map(namesFrom);
  const isMore = ({ name = "" }, at) =>
    all[at].length === 0 &&
    !SHOWS.test(name) &&
    !/^(?:ls|uniq|tr|xargs|cd|true|:|exit)$/u.test(name);
  if (programs.some(isMore)) return [];
  return all
    .flat()
    .filter(({ text, isFolder }) => isFolder || IS_KEY_FILE.test(text))
    .map(({ isFolder, ...word }) =>
      isFolder ? { ...word, text: `${word.text.replace(/\/$/u, "")}/*` } : word
    );
}

/** The commands whose output comes through a pipe, the next one first: `find ~/.ssh | sort | xargs cat`. */
function comeBefore({ from }) {
  const all = [];
  for (let one = from; one?.words && all.length < MAX_NESTED; one = one.from) all.push(one);
  return all;
}

/** The commands in `< <(find ~/.ssh)` and `<<< "$(find ~/.ssh)"`. */
const putInto = ({ reads, document }) => [...reads, document].flatMap((word) => word?.by ?? []);

/** What a program like `python3` runs: files (`word`), a `line` of shell, a `module`, `code`, or something nobody can see. */
function whatRuns({ kind, code, value, onlyChecks }, { name, args, reads, document, from }) {
  const all = [];
  let isChecked = false; // bash -n x.sh
  const isTest = args.some(({ text }) => text === "--test");
  for (let at = 0; at < args.length; at += 1) {
    const { text } = args[at];
    const first = RUNS_FIRST.exec(text);
    if (first && kind !== "python") {
      const word = first[1] === undefined ? args[at + 1] : { ...args[at], text: first[1] };
      if (word && (kind === "shell" || /^[./~]/u.test(word.text))) all.push({ word });
    }
    if (code.test(text)) {
      const own =
        /^--\w+=([\s\S]*)$/u.exec(text)?.[1] ??
        (kind === "python" && !text.endsWith("c") ? text.slice(text.indexOf("c") + 1) : undefined);
      const given =
        own === undefined
          ? args[at + (kind === "shell" && /o/iu.test(text) ? 2 : 1)]
          : { ...args[at], text: own }; // bash -ceuo pipefail '...'
      return [
        ...all,
        kind === "shell"
          ? { line: given?.text ?? "", given }
          : { code: given?.text ?? "", isOpen: given?.isOpen, given }
      ];
    }
    if (onlyChecks?.test(text)) isChecked = true;
    if (kind === "shell" && text.startsWith("+")) isChecked = false;
    const [, attached] = (kind === "python" && /^-[bBdEiIOqsSuvx]*m(.*)$/su.exec(text)) || [];
    if (attached)
      return [...all, { module: { ...args[at], text: attached }, rest: args.slice(at + 1) }]; // -mpytest
    if (attached === "")
      return args[at + 1] ? [...all, { module: args[at + 1], rest: args.slice(at + 2) }] : all;
    if (value.test(text)) {
      at += 1;
      continue;
    }
    if (text === "-" || text === "/dev/stdin" || (kind === "shell" && text === "-s")) break;
    if (/^[-+]./u.test(text)) continue;
    if (/^(?:tsx|deno|bun|pm2|forever)$/u.test(name) && /^(?:run|watch|start)$/u.test(text))
      continue;
    if (/^(?:deno|bun)$/u.test(name) && !/\.\w+$/u.test(text) && !args[at].isOpen) return all; // `bun install`, `deno test`
    if (isTest && args[at].isOpen) continue; // `node --test test/*.mjs` is a test run, like those of pytest or jest
    if (isChecked) return all;
    all.push({ word: args[at] });
    if (kind === "python" && args[at + 1]?.text === "shell" && /(?:^|\/)manage\.py$/u.test(text)) {
      at += 1;
      continue;
    } // manage.py shell < x.py
    if (!isTest) return all;
  }
  if (all.length > 0 && isTest) return all;
  // No file: the program comes in from outside.
  if (isChecked) return all;
  const asGiven = ({ text, isOpen }) => [
    ...all,
    kind === "shell" ? { line: text } : { code: text, isOpen }
  ];
  if (document) return asGiven(document);
  if (reads.length > 0) return [...all, { word: reads.at(-1) }];
  if (!from) return [...all, { isWaiting: true }];
  const given = from.words ? programOf(from.words) : {};
  if (given.name === "cat" && given.args.length > 0)
    return [
      ...all,
      ...given.args.filter(({ text }) => !text.startsWith("-")).map((word) => ({ word }))
    ];
  if (given.name === "cat") {
    // it passes on what it gets
    if (from.document) return asGiven(from.document);
    if (from.reads.length > 0) return [...all, { word: from.reads.at(-1) }];
    if (!from.from) return [...all, { isWaiting: true }];
  }
  if (/^(?:echo|printf)$/u.test(given.name ?? "")) {
    const said = given.args.map(({ text }) => text).join(" ");
    if (!/\\(?:[xuU][0-9a-fA-F]|0?[0-7]{2})/u.test(said))
      return asGiven({ text: said, isOpen: given.args.some(({ isOpen }) => isOpen) }); // '\x72m' is rm
  }
  return [...all, {}];
}

/** The files of a program in `RUNS_A_SOURCE`. */
function sourcesOf({ name, args, reads = [], from }) {
  const at = PACKAGE_RUNNERS.has(name)
    ? args.slice(0, 4).findIndex(({ text }) => RUNS_A_SOURCE.has(text))
    : -1; // npx wrangler d1 execute shop --file=x.sql
  const [program, own] = at < 0 ? [name, args] : [args[at].text, args.slice(at + 1)];
  const pattern = RUNS_A_SOURCE.get(program);
  // `jupyter nbconvert --to html x.ipynb` runs nothing.
  if (
    !pattern ||
    ([program, own[0]?.text].some((one) => /^(?:jupyter-)?nbconvert$/u.test(one)) &&
      !own.some(({ text }) => text === "--execute"))
  )
    return [];
  const given = from?.words ? programOf(from.words) : {};
  const all = [...own, ...reads, ...(given.name === "cat" ? given.args : [])];
  const getsSql = GETS_SQL.has(program) && !hasStatement(own);
  const found = [];
  let before = "";
  for (const [index, word] of all.entries()) {
    const last = all[index - 1]?.text;
    if (/^(?:--?o(?:utput)?=|[.\\]o)/u.test(word.text) || /^--?o(?:utput)?$/u.test(last)) continue; // psql -o x.sql writes it
    // --file=x.sql, psql -qfx.sql, mysql -e 'source x.sql;'
    const text = word.text
      .replace(
        /^(?:-[\w-]+=|-[a-zA-Z]{0,20}?[fi](?=[^=]*\.\w+$)|(?:source|\\\.|\.read|\\ir?)\s+)/u,
        ""
      )
      .replace(/;$/u, "");
    const plain = text.replace(/\s/gu, "_");
    const isNamed =
      /^(?:--file=|(?:source|\\\.|\.read|\\ir?)\s+\S+$)/u.test(word.text) ||
      last === "--file" ||
      (NAMES_SQL.has(program) && /^-[a-zA-Z]*f$/u.test(last));
    const isSql =
      pattern === IS_SQL &&
      !word.by &&
      !text.startsWith("-") &&
      (index < own.length ? isNamed : getsSql); // whatever the file is called
    if (isSql || pattern.test(before + plain))
      found.push({
        ...word,
        text,
        kind: isSql ? "sql" : undefined,
        isMaybe: found.length > 0 && pattern !== IS_SQL
      });
    // go run main.go util.go
    else if (/^(?:-jar|-m|--module)$/u.test(text) || (found.length > 0 && pattern !== IS_SQL))
      break;
    else if (
      ![word, all[index - 1]].some((one) => one?.text.startsWith("-")) &&
      before.length + plain.length < 200
    )
      before += `${plain} `;
  }
  return found;
}

/** `psql -c "COPY orders FROM STDIN" < x.csv` reads data. `psql "host=db user=me" < dump` reads SQL. */
const hasStatement = (args) => args.some(({ text }) => /\s/u.test(text) && !/^\w+=/u.test(text));

/** It gets from outside what it runs: `bash -s`, `python3 -`, `psql shop`. */
function isWaiting({ name, args }) {
  const runner = runnerOf(name);
  if (runner) return whatRuns(runner, { name, args, reads: [] }).some((one) => one.isWaiting);
  return (
    RUNS_A_SOURCE.get(name) === IS_SQL &&
    !hasStatement(args) &&
    sourcesOf({ name, args }).length === 0
  );
}

/** The files that a line of shell writes itself. `texts`: `cat > x.py <<EOF` shows what will be in the file. */
function changesOf(commands, folders, isStrict) {
  const pathsOf = ({ text }) => pathsIn(folders, text);
  const paths = [];
  const texts = new Map();
  let everything = false;
  const change = (word) => {
    if (word.isOpen)
      everything ||= isStrict; // a script writes to "$LOG" all the time
    else paths.push(...pathsOf(word).map((path) => path.toLowerCase()));
  };
  for (const { name, args, writes, document } of commands) {
    const plain = args.filter(({ text }) => !text.startsWith("-"));
    if (
      name === "cat" &&
      plain.length === 0 &&
      document &&
      writes.length === 1 &&
      !writes[0].isOpen &&
      !writes[0].isMore
    ) {
      for (const path of pathsOf(writes[0])) {
        if (texts.has(path.toLowerCase())) paths.push(path.toLowerCase());
        texts.set(path.toLowerCase(), document);
      }
      continue;
    }
    // The x of `tar xf a.tar` comes first or after a dash. Anywhere else, it is the name of a file.
    const isOption = ({ text }, at) => at === 0 || text.startsWith("-") || !/tar$/u.test(name);
    if (
      name &&
      Object.hasOwn(BRINGS_FILES, name) &&
      args.some((arg, at) => isOption(arg, at) && BRINGS_FILES[name].test(arg.text))
    )
      everything = true;
    // What a script writes itself stands in it. Only what it fetches or decodes does not.
    if (!isStrict && !FETCHES.test(name ?? "")) continue;
    writes.forEach(change);
    if (EDITS.test(name ?? "")) plain.forEach(change);
    else if (/^(?:cp|mv|ln|install|rsync|scp)$/u.test(name ?? ""))
      args
        .filter(
          (_, at) =>
            at === args.length - 1 || /^(?:-t|--target-directory)$/u.test(args[at - 1]?.text)
        )
        .forEach(change);
    else if (
      /^(?:sed|perl|ruby)$/u.test(name ?? "") &&
      args.some(({ text }) => /^(?:-[a-zA-Z]*i|--in-place)/u.test(text))
    )
      plain.forEach(change);
    else if (name === "dd")
      args
        .filter(({ text }) => text.startsWith("of="))
        .forEach((word) => change({ ...word, text: word.text.slice(3) }));
    if (name === "curl")
      args.forEach((word, at) => {
        if (/^(?:-[a-zA-Z]*o|--output)$/u.test(args[at - 1]?.text)) change(word);
      });
  }
  return { paths, texts, everything };
}

/**
 * The commands in a text for the shell, with quotes and backslashes resolved. A word `isOpen` when only the shell knows what
 * it becomes: a variable, a `*`, or what another command writes (PUT_IN, and `by` that command, `isFile` for `<(a)`). Where the text cannot be
 * followed, there is a command that `isCut`. This is one list, or one for each shell where they read the text differently.
 */
function readingsOf(text, isPowerShell = false) {
  // Whoever sets HOME or PWD in the command means another folder.
  const home = /(?<!\$|\$\{)\bHOME\b/u.test(text) ? undefined : homedir();
  const isHere = !/(?<!\$|\$\{)\bPWD\b/u.test(text);
  const readings = [];
  for (const shell of SHELLS) {
    // `left`: brackets in brackets are read more than once. That has to come to an end.
    const all = {
      commands: [],
      shell,
      isPowerShell,
      home,
      isHere,
      left: 20 * text.length + 10_000,
      isDifferent: false
    };
    readShell(text, all);
    if (isPowerShell) for (const command of all.commands) command.words = withoutValue(command);
    readings.push(all.commands);
    if (!all.isDifferent) break;
  }
  // A shell for which the text ends too early is not the one that it was written for. It still runs what comes before that.
  const isFor = readings.some((commands) => !commands.some((one) => one.isCut));
  return isFor ? readings.map((commands) => commands.filter((one) => !one.isUnfinished)) : readings;
}

/**
 * The words of a command in PowerShell. `$x = python x.py` runs what stands behind the `=`. `$x.Length -gt 1`, "text" and @(1, 2)
 * are values, and only `& $x` starts a program.
 */
function withoutValue({ words, isCalled, isCut }) {
  let rest = words;
  for (let turn = 0; !isCalled && !isCut && rest.length > 0 && turn < MAX_NESTED; turn += 1) {
    const [first, sign] = rest;
    const isGiven = /^[$[]/u.test(first.text);
    const at = isGiven ? first.text.indexOf("=") + 1 : 0;
    if (isGiven && /^(?:[-+*/%]|\?\?)?=$/u.test(sign?.text)) rest = rest.slice(2);
    else if (at > 0 && at < first.text.length) {
      // $x=python x.py
      const text = first.text.slice(at);
      rest = [{ ...first, text, isOpen: /[$*?[]/u.test(text) }, ...rest.slice(1)];
    } else return first.isQuoted || /^[$[@\d-]/u.test(first.text) ? [] : rest;
  }
  return rest;
}

/** `$(pwd)` and `$(cd "$(dirname "$0")" && pwd)`: the folder it is in, or the one of the script. Both are looked into. */
const isThisFolder = (commands) =>
  commands.length > 0 &&
  commands.every(({ words: [first, ...rest] }) => {
    const [to, ...more] = rest.filter(({ text }) => !text.startsWith("-")).map(({ text }) => text);
    if (more.length > 0) return false;
    return (
      (first?.text === "pwd" && !to) ||
      (first?.text === "cd" && to === ".") ||
      (first?.text === "dirname" &&
        /^\$(?:0|BASH_SOURCE|\{(?:0|BASH_SOURCE(?:\[0\])?)\})$/u.test(to ?? ""))
    );
  });

/** Writes into `all.commands`. A document is the text after `<<EOF`: no commands, except those in `$( )`. */
function readShell(text, all, start = 0, isDocument = false) {
  const { commands, isPowerShell, home, isHere } = all;
  const escape = isPowerShell ? "`" : "\\";
  const simpleVariable = /\$(?:\{(\w+)\}|(\w+)|[@*#?!$-])/uy;
  const redirection = /&>>?[|!]?|<<<|<<-?|<>|[<>]&|>>?[|!]?|</uy;
  const operator = /&&|\|\||\|&|;;&|;;|;[&|]|[;&|()\n]/uy;
  const ordinary = /[^\\`"$]+/y; // without `u`, which steps back from the middle of an emoji
  const noSums = new Set();
  let nested = 0; // ${x:-${y:-...}} and $(( $(( ... )) ))
  let at = 0;
  return read("", start);

  function match(pattern) {
    pattern.lastIndex = at;
    return pattern.exec(text);
  }

  /** Whether the shell that the text is read for is one of these. The others read it in another way. */
  function only(...shells) {
    all.isDifferent = true;
    return shells.includes(all.shell);
  }

  /** From here on, it is not known here what the text means. `isUnfinished`: for the shell as well, because the text ends too early. */
  function giveUp(isUnfinished = false) {
    commands.push({
      words: [{ text: "$", isOpen: true }],
      reads: [],
      writes: [],
      isCut: true,
      isUnfinished
    });
    at = text.length;
  }

  function isSpent() {
    all.left -= 1;
    if (all.left === 0) giveUp();
    if (all.left <= 0) at = text.length;
    return all.left <= 0;
  }

  /** Up to `end`, which closes it. Returns the commands in between. `outside`: the documents that the line around it waits for. */
  function read(end, depth, outside = []) {
    if (depth > MAX_BRACKETS) {
      giveUp();
      return [];
    }
    const before = commands.length;
    const waiting = []; // documents that begin after this line
    const groups = []; // the open brackets. What `isText` holds no commands: `x=(a b)`, and the pattern `*(a|b)`
    const cases = []; // the open `case x in`: how many brackets are open around it, whether a pattern `isNext`, and whether the last word `isIn`
    let isTest = false; // [[ ... ]]
    let isFirst = end === "" && depth === 0;
    let isStart; // the shell takes the next word for one of its own, if it is one
    let isBefore; // there is no program yet, only `if`, `x=1` and the like
    let isPlain; // ... which sh knows as well
    let opener; // what the next word is a name for
    let unclearAt; // where a bracket was closed that means different things
    let word;
    let redirect;
    let command;
    let inside = 0; // how many of { }, if, loops and case are open
    const begin = (from, isGroup = false) => {
      command = {
        words: [],
        reads: [],
        writes: [],
        document: undefined,
        from,
        isGroup,
        isInside: inside > 0 || groups.length > 0,
        level: groups.length,
        group: groups.at(-1)
      };
      isStart = !groups.at(-1)?.isText;
      isBefore = true;
      isPlain = true;
      opener = undefined;
    };
    const put = (more, isOpen = false, isQuoted = false) => {
      word ??= { text: "", isOpen: false, isQuoted: false };
      word.text += isPowerShell ? more.replaceAll("\\", "/") : more;
      word.isOpen ||= isOpen;
      word.isQuoted ||= isQuoted;
    };
    /** Whether the next `)` ends a pattern, as in `case x in a)`, and closes no bracket. */
    const endsPattern = () =>
      cases.length > 0 && cases.at(-1).isNext && cases.at(-1).brackets === groups.length;
    /** Whether this is the `in` of `case x in(a) b;; esac`. For zsh, it can be a `{`. */
    const isIn = () => {
      if (!word || word.isQuoted || !/^(?:in$|\{)/u.test(word.text) || !endsPattern()) return false;
      const { isCase, words: before } =
        (command.words.length > 0 ? command : commands.at(-1)) ?? {};
      return isCase === true && before.length === cases.at(-1).words + 1;
    };
    /** Before its own words, the shell needs no `;` in `} then b`, `[[ x ]] do b`, `for x do b`. In zsh, `[[ x ]] b` is enough. */
    const addWord = () => {
      const own = word.isQuoted ? "" : word.text;
      if (/^\{./u.test(own) && isIn()) {
        // case x {a) b;; }
        const parts = [
          { ...word, text: "{" },
          { ...word, text: own.slice(1) }
        ];
        for (word of parts) addWord();
        return;
      }
      const open = cases.at(-1);
      const isEnd = open?.isIn && !open.isInBrackets && /^(?:esac|\})$/u.test(own); // case x in esac
      if (open) open.isIn = isIn();
      isPlain ||= isEnd;
      let isOwn =
        (isStart || isEnd) && OWN_WORDS.has(own) && !(isTest && own !== "!" && only("bash", "zsh")); // for sh, [[ is an ordinary program
      // These two change what a `)` is.
      if (isOwn && !isEnd && /^(?:case|esac)$/u.test(own))
        isOwn = (!command.isLate || only("zsh")) && (isPlain || only("bash", "zsh"));
      if (own === "esac" && !isEnd && command.from && endsPattern()) isOwn = false; // case x in a|esac) b;; esac
      if (own === "repeat") isOwn &&= only("zsh");
      const isOption = isStart && /^-[p-]$/u.test(own); // time -p
      if (isStart && !isBefore && (isOwn || command.isDone)) {
        const [kept, wasPlain] = [word, isPlain];
        word = undefined;
        endCommand("");
        [word, isPlain] = [kept, wasPlain];
      }
      if (command.isBoth) all.isDifferent = true; // sh runs `b` in `a &>x b`
      command.words.push(word);
      isBefore &&=
        BEFORE_A_COMMAND.has(own) || own === "time" || isOption || IS_A_VALUE.test(word.text);
      isPlain &&= isOwn && !NOT_IN_SH.has(own);
      command.isDone = (isTest && own === "]]") || (own === "}" && (isOwn || only("zsh"))); // { a }
      if (own === "]]") isTest = false;
      if (isOwn) {
        if (/^(?:\{|if|while|until|for|foreach|select|repeat|case)$/u.test(own)) {
          inside += 1;
          command.isInside = true;
        } else if (/^(?:\}|fi|done|esac)$/u.test(own)) inside = Math.max(0, inside - 1);
        if (own === "[[") isTest = true;
        if (own === "case" && !endsPattern()) {
          cases.push({
            brackets: groups.length,
            isNext: true,
            from: commands.length,
            words: command.words.length
          });
          command.isCase = true;
        } else if (own === "esac" || (own === "}" && endsPattern() && only("zsh"))) cases.pop();
        opener = TAKES_A_NAME.has(own) ? own : undefined;
        isStart = !/^(?:for|foreach|select|repeat|case|\[\[)$/u.test(own);
        return;
      }
      isStart = !groups.at(-1)?.isText && (opener !== undefined || command.isDone || isOption);
      if (opener !== "function") opener = undefined;
    };
    const endWord = () => {
      if (!word) return;
      if (!redirect) addWord();
      else if (redirect === "<<<") command.document = word;
      else if (redirect.startsWith("<<"))
        waiting.push({
          command,
          end: `${word.text}${text[at] === "\r" ? "\r" : ""}`,
          isQuoted: word.isQuoted,
          hasTabs: redirect.endsWith("-")
        });
      else if (redirect.endsWith("&") && /^[0-9-]+$/u.test(word.text)) {
        if (!redirect.startsWith("<") && !/^(?:[12]|[12]?-)$/u.test(word.text))
          command.goesTo = word.text; // env >&5
      } else if (word.text !== "/dev/null") {
        (redirect.startsWith("<") ? command.reads : command.writes).push({
          ...word,
          isMore: redirect.includes(">>")
        });
      }
      word = undefined;
      redirect = undefined;
    };
    const endCommand = (then, isPattern = false) => {
      endWord();
      const last = command;
      const isEmpty =
        last.words.length + last.reads.length + last.writes.length === 0 && !last.document;
      if (!isEmpty) commands.push(Object.assign(last, { isFirst, then, isPattern }));
      for (
        let index = commands.length - 1;
        isPattern &&
        index > cases.at(-1).from &&
        !commands[index].isCase &&
        commands[index - 1].then === "|";
        index -= 1
      )
        commands[index - 1].isPattern = true; // a|b)
      if (isPattern) Object.assign(cases.at(-1), { isNext: false, isInBrackets: false });
      else if (/^;[;&|]/u.test(then) && cases.at(-1)?.brackets === groups.length)
        Object.assign(cases.at(-1), { isNext: true, from: commands.length });
      if (!isEmpty || then === "(") isFirst = false;
      // Who reads what several commands write together, `(a; b) | sh`, cannot tell what it is.
      if (then.startsWith("|") && then !== "||") begin(isEmpty ? {} : last);
      else if (isEmpty && /^[(\n]$/u.test(then))
        begin(last.from, then === "(" || last.isGroup); // a | (b; c), and a line break after `a |`
      else begin();
      command.isBehind = then === ")" && !isPattern; // (a; b) > x
    };
    /** Whether this goes on after a `|` in `[[ x =~ a|b ]]`. */
    const isAfterOr = () => isTest && text[at - 1] === "|" && text[at - 2] !== "|";
    /** `f()`. But `x @()` is a pattern, and what `@()` and `f()#` are depends on the shell and its settings. */
    const isFunction = () => {
      if (isTest || groups.at(-1)?.isText) return false;
      const [found] = /^\(\s*\)#?/u.exec(text.slice(at, at + 50)) ?? [];
      const isPattern = /[?*+@!]$/u.test(word?.text ?? "");
      if (found && (found.endsWith("#") || (isPattern && isStart))) giveUp();
      return found !== undefined && !isPattern;
    };
    /**
     * `(a; b)` holds commands, and in `[[ (a == b) && c ]]` a condition. `x=(a b)` is a list, `*(a|b)` and in zsh `ls (#i)a` are
     * patterns, and `f()` is a function.
     */
    const openGroup = () => {
      const isUnclear = isStart && !redirect && word?.text === "!"; // !(a) means ! (a), or a pattern
      if (opener === "function" && !word && !/^\(\s*\)/u.test(text.slice(at, at + 50))) giveUp(); // in zsh, a pattern for names
      if (word && isStart && !redirect && !word.isQuoted && OWN_WORDS.has(word.text)) endWord(); // if(a) then b
      const last = command.words.at(-1)?.text;
      const isCondition =
        isTest &&
        !word &&
        !groups.at(-1)?.isPattern &&
        !isAfterOr() &&
        (last === undefined || last === "[[" || last === "!");
      const isList = word !== undefined && !word.isQuoted && /^\w+\+?=$/u.test(word.text);
      const isPattern =
        !isCondition &&
        !isList &&
        !isPowerShell &&
        (word !== undefined || !isStart || redirect !== undefined || isAfterOr()) &&
        !isFunction();
      const isInWord = isList || isPattern;
      groups.push({
        isText: isCondition || isInWord,
        isInWord,
        isPattern,
        isUnclear,
        word,
        redirect,
        isBefore,
        isCase: command.isCase,
        words: isInWord ? command.words.slice(0, 50) : []
      });
      if (isInWord) redirect = undefined;
    };
    /** After it, the word goes on, and so does the command: `x=(a b) c`, `rm !(a)b c`. All its words are looked at once more. */
    const goOn = (group) => {
      const inside = group.words.flatMap(({ by = [] }) => by); // the commands that stand in these words
      all.left = Math.max(1, all.left - lettersOf(group.words) - 10 * inside.length);
      command.words = group.words;
      command.isCase = group.isCase;
      word = { text: `${(group.word?.text ?? "").slice(0, 200)}()`, isOpen: true, isQuoted: false };
      redirect = group.redirect;
      isStart = false;
      isBefore = group.isBefore;
      if (!group.isPattern && /^[^\s;&|()<>]/u.test(text[at] ?? "") && only("zsh")) endWord(); // x=(a)b is x=(a) b
    };
    /** What the commands in between write is put in here. */
    const fill = (inner, isFile = false) => {
      if (isHere && !isFile && !word?.text && isThisFolder(inner)) {
        put(".");
        return;
      }
      put(PUT_IN, true);
      if (isFile) word.isFile = true;
      word.by ??= [];
      for (const one of inner) word.by.push(one);
    };
    /** `...` in the old way: the backslashes in it are for the next one inside. `within`: the quotes or the document around it. */
    const oldBrackets = (within) => {
      let to = at + 1;
      while (to < text.length && text[to] !== "`") to += text[to] === "\\" ? 2 : 1;
      const raw = text.slice(at + 1, to);
      const isForQuotes =
        within === '"' || (within === "document" && raw.includes('\\"') && only("sh"));
      const inner = raw.replace(isForQuotes ? /\\([\\`$"])/gu : /\\([\\`$])/gu, "$1");
      const count = commands.length;
      at = to + 1;
      if (to >= text.length) giveUp(true);
      else readShell(inner, all, depth + 1);
      fill(commands.slice(count));
    };
    /**
     * Whether every shell finds the end of this sum in the same place. They do not agree on brackets in quotes, after a
     * backslash or in `${ }`: for zsh, `$((a "("))` is the output of a command. bash 5.2 writes `case x in (a)` without the first.
     */
    const hasOneEnd = (sum) => {
      let rest = sum;
      for (let before; before !== rest && all.left > 0; ) {
        // from the inside out
        before = rest;
        all.left -= before.length;
        rest = before.replace(HAS_ONE_MEANING, "");
      }
      return all.left > 0 && !/[()[\]{}"'`]|\\(?!\r?\n)/u.test(rest) && !/\bcase\b/u.test(sum);
    };
    /** `((1 << 2))`, `$((...))`, `$[...]` and `x[...]` calculate, and only what stands in `$( )` there is a command. `((a); b)` are commands. */
    const calculates = (opening) => {
      if (noSums.has(at)) return false;
      const from = at;
      const kept = word && { ...word };
      const [commandsBefore, waitingBefore, byBefore] = [
        commands.length,
        waiting.length,
        word?.by?.length
      ];
      const takeBack = () => {
        word = kept;
        if (word?.by) word.by.length = byBefore;
      };
      const [open, close] = opening.endsWith("[") ? "[]" : "()";
      let inside = 0;
      let isCut = false;
      let plain = ""; // `$(git status | wc -l) > 0` is a sum, whatever stands in the brackets
      nested += 1;
      if (nested > MAX_BRACKETS) all.left = 0;
      at += opening.length;
      while (at < text.length && !isSpent()) {
        const char = text[at];
        if (char === close && inside === 0) {
          isCut = opening !== "[" && !hasOneEnd(text.slice(from + opening.length, at));
          if (isCut || (close === ")" && text[at + 1] !== ")") || !isSum(opening, plain)) break;
          at += close === ")" ? 2 : 1;
          nested -= 1;
          takeBack();
          return true;
        }
        if (char === open) inside += 1;
        if (char === close) inside -= 1;
        if (quoteInside("")) plain += "'_'";
        else if (expand("")) plain += PUT_IN;
        else {
          const to = at + (char === "\\" ? 2 : 1);
          plain += text.slice(at, to);
          at = to;
        }
      }
      nested -= 1;
      if (!isCut) noSums.add(from);
      at = from;
      takeBack();
      commands.length = commandsBefore;
      waiting.length = waitingBefore;
      if (isCut || all.left <= 0) giveUp();
      return false;
    };
    /** `${x:-...}`, in which quotes and commands can stand. */
    const variable = (within) => {
      const from = at;
      const kept = word && { ...word };
      const hasValue = /^\$\{[!#]?[\w@*]+(?:\[[^\]]{0,200}\])?:?[-=?+]/u.test(
        text.slice(at, at + 300)
      );
      nested += 1;
      if (nested > MAX_BRACKETS) all.left = 0;
      at += 2;
      while (at < text.length && text[at] !== "}" && !isSpent()) {
        if (text[at] === escape) at += 2;
        // Inside of quotes, a ' is an ordinary character for sh in "${x:-it's}", and for zsh also in "${x%'}'}".
        else if (text[at] === "'" && within && !(hasValue ? only("bash") : only("bash", "sh")))
          at += 1;
        else if (quoteInside(within)) continue;
        else if (
          !within &&
          (text[at] === "<" || text[at] === ">") &&
          text[at + 1] === "(" &&
          only("bash")
        ) {
          at += 2;
          fill(read(")", depth + 1, waiting), true);
        } else if (!expand(within)) at += 1;
      }
      nested -= 1;
      if (at >= text.length) giveUp(true);
      at += 1;
      const by = word?.by;
      word = kept;
      put(text.slice(from, Math.min(at, from + 500)), true);
      if (by) word.by = by;
    };
    /** What the shell puts in at this place, inside of quotes as well. False where there is an ordinary character. */
    const expand = (within) => {
      if (text[at] === "`" && !isPowerShell) oldBrackets(within);
      else if (text[at] !== "$") return false;
      else if (text[at + 1] === "(") {
        if (!isPowerShell && text[at + 2] === "(" && calculates("$((")) put(PUT_IN, true);
        else {
          at += 2;
          fill(read(")", depth + 1, waiting));
        }
      } else if (text[at + 1] === "[" && !isPowerShell && calculates("$[")) put(PUT_IN, true);
      else {
        const found = match(simpleVariable);
        const name = found?.[1] ?? found?.[2];
        if (!found && text[at + 1] === "{") {
          if (/^\$\{(?:[\s|]|\([^)\s]*e)/u.test(text.slice(at, at + 50)))
            giveUp(); // bash 5.3 runs ${ a; }, and zsh ${(e)x}
          else variable(within);
          return true;
        }
        if (!found) put("$");
        else if (name === "HOME" && home) put(home);
        else if (name === "PWD" && isHere && !word?.text) put(".");
        else put(found[0], true);
        at += found?.[0].length ?? 1;
      }
      return true;
    };
    /** '...', "...", $'...' and $"...". False where none of them begins. */
    const quote = (within) => {
      if (text[at] === "'") {
        const to = text.indexOf("'", at + 1);
        put(text.slice(at + 1, to < 0 ? text.length : to), false, true);
        if (to < 0) giveUp(true);
        at = to < 0 ? text.length : to + 1;
      } else if (text[at] === '"') {
        put("", false, true);
        at += 1;
        quoted('"');
      } else if (isPowerShell || text[at] !== "$" || !/^["']$/u.test(text[at + 1] ?? ""))
        return false;
      else if (text[at + 1] === '"') {
        if (!only("bash")) put("$");
        at += 1;
      } else {
        let to = at + 2;
        while (to < text.length && text[to] !== "'") to += text[to] === "\\" ? 2 : 1;
        if (!only("bash", "zsh")) {
          // for sh, it is a $ and then '...', which may end at \'
          put("$");
          at += 1;
          return true;
        }
        const inner = text.slice(at + 2, to);
        put(inner, inner.includes("\\"), true);
        if (to >= text.length) giveUp(true);
        at = to + 1;
      }
      return true;
    };
    /** In a sum and in `${ }`, '...' does not always protect what stands in it: `$(('$(a)'))` and `${x['$(a)']}` run `a`. */
    const quoteInside = (within) => {
      const from = at;
      if (!quote(within)) return false;
      const inner = text[from] === '"' ? "" : text.slice(from, at);
      const hasCommand = inner.includes("$(")
        ? inner.lastIndexOf(")") > inner.indexOf("$(")
        : inner.indexOf("`") !== inner.lastIndexOf("`");
      if (hasCommand) readShell(inner, all, depth + 1, true);
      return true;
    };
    /** "...", or a document, which has no end. */
    const quoted = (until) => {
      while (at < text.length && text[at] !== until && !isSpent()) {
        const next = text[at + 1];
        if (text[at] === escape && next !== undefined) {
          if (next !== "\n")
            put(/[$`\\]/u.test(next) || next === until ? next : text.slice(at, at + 2));
          at += 2;
        } else if (!expand(until ?? "document")) {
          const [more] = match(ordinary) ?? [text[at]];
          put(more);
          at += more.length;
        }
      }
      if (until && at >= text.length) giveUp(true);
      at += 1;
    };

    begin();
    if (isDocument && depth === start) {
      put("");
      quoted(undefined);
      return word;
    }
    while (at < text.length && !isSpent()) {
      const char = text[at];
      if (char === ")") endWord(); // esac)
      const isPattern = char === ")" && endsPattern();
      if (char === end && groups.length === 0 && !isPattern) break;
      if (char === escape) {
        if (text[at + 1] !== "\n") put(text[at + 1] ?? "", false, true);
        at += 2;
      } else if (quote("") || expand("")) continue;
      else if (
        char === "#" &&
        !word &&
        !groups.at(-1)?.isPattern &&
        !(isAfterOr() && only("bash", "zsh"))
      ) {
        if (
          unclearAt === at ||
          groups.some((group) => group.isUnclear) ||
          (endsPattern() && cases.at(-1).isInBrackets)
        )
          giveUp(); // `(a|#b)` is a pattern in zsh
        at = text.includes("\n", at) ? text.indexOf("\n", at) : text.length;
      } else if (char === " " || char === "\t" || char === "\r") {
        endWord();
        at += 1;
      } else if (
        text[at + 1] === "(" &&
        ("<>".includes(char) ||
          (char === "=" &&
            !isPowerShell &&
            /^(?:\w+\+?=)?$/u.test(word?.text ?? "") &&
            only("zsh")))
      ) {
        // <(a), and =(a) in zsh
        at += 2;
        fill(read(")", depth + 1, waiting), true);
      } else if (
        char === "<" ||
        char === ">" ||
        (char === "&" && text[at + 1] === ">" && all.shell !== "sh")
      ) {
        if (
          word &&
          !word.isQuoted &&
          (/^[0-9]+$/u.test(word.text) || (/^\{\w+\}$/u.test(word.text) && only("bash", "zsh")))
        )
          word = undefined; // 2> errors.log
        endWord();
        [redirect] = match(redirection);
        if (redirect.endsWith("!") && !only("zsh")) redirect = redirect.slice(0, -1); // others write to a file named !
        at += redirect.length;
        command.isLate = true;
        if (char === "&") command.isBoth = true;
        if (/^<<-?$/u.test(redirect) && (isTest || groups.at(-1)?.isText)) giveUp(); // no document in [[ x =~ a<<b ]]
      } else if (match(operator)) {
        const [found] = match(operator);
        if (/[;&]/u.test(found)) while (groups.at(-1)?.isPattern && only("zsh")) groups.pop(); // for zsh, the pattern ends there: a (b & c
        if (found === "(" && isIn()) endWord();
        if (found === "(" && !word && endsPattern()) {
          // case x in (a) b;;
          at += 1;
          cases.at(-1).isInBrackets = true;
          continue;
        }
        if (
          found === "(" &&
          !isPowerShell &&
          !isTest &&
          !redirect &&
          text[at + 1] === "(" &&
          (!word || (isStart && OWN_WORDS.has(word.text)))
        ) {
          if (calculates("((")) {
            endWord();
            isFirst = false;
            if (!isBefore) endCommand(""); // for ((;;)) do b
            continue;
          }
        }
        if (found === "(") openGroup();
        const closed = found === ")" && !isPattern ? groups.pop() : undefined;
        at += found.length;
        endCommand(found, isPattern);
        if (found === "&" && isPowerShell) command.isCalled = true;
        if (closed?.isInWord) goOn(closed);
        if (closed?.isUnclear) unclearAt = at; // !(a)#
        if (found === "\n") readDocuments(waiting, depth, end === ")");
      } else if (
        char === "~" &&
        home &&
        (!word || (word.text === "" && only("zsh"))) &&
        /^(?:[/:\s;&|)]|$)/u.test(text[at + 1] ?? "")
      ) {
        put(home);
        at += 1;
      } else if (isPowerShell && (char === "{" || char === "}")) {
        // ForEach-Object { .\x.ps1 $_ }
        endCommand(";");
        at += 1;
      } else if (
        char === "}" &&
        word?.text &&
        !word.braces &&
        /^(?:[\s;&|()<>]|$)/u.test(text[at + 1] ?? "") &&
        only("zsh")
      ) {
        // {b}
        endWord();
        put(char);
        at += 1;
        endWord();
      } else if (
        char === "{" &&
        !word &&
        isStart &&
        /[^\s}]/u.test(text[at + 1] ?? "") &&
        only("zsh")
      ) {
        // {b;}
        put(char);
        at += 1;
        endWord();
      } else if (
        char === "[" &&
        (isBefore || isStart) &&
        word &&
        !word.isQuoted &&
        !isPowerShell &&
        word.text.length < 200 &&
        /^[A-Za-z_]\w*$/u.test(word.text) &&
        calculates("[")
      )
        put("[0]", true);
      else {
        const isOpen =
          "*?[".includes(char) && !(char === "[" && (!word || word.text === "["))
            ? true
            : char === "{" && /^\{[^\s}]*(?:,|\.\.)/u.test(text.slice(at, at + 200));
        put(char, isOpen);
        if (char === "{") word.braces = (word.braces ?? 0) + 1;
        if (char === "}" && word.braces) word.braces -= 1;
        at += 1;
      }
    }
    endCommand("");
    if (end && at >= text.length) giveUp(true);
    else if (waiting.length > 0 && only("bash")) outside.push(...waiting); // `x=$(cat <<E)`, and the document in the next line
    at += 1;
    return commands.slice(before);
  }

  /** Whether it is a sum for the shell that the text is read for. sh runs the commands in `((a))`, and in `$[ ; a ; ]`. */
  function isSum(opening, inner) {
    if (opening === "$((") return true;
    if (opening === "[") return !/[\s;&|<>()]/u.test(inner) || only("bash");
    return (
      !(LOOKS_LIKE_A_COMMAND.test(inner) || (opening === "$[" && /[;\n]/u.test(inner))) ||
      only("bash", "zsh")
    );
  }

  /** The lines after `<<EOF`, up to a line that only says EOF. Unless that stands in quotes, the shell puts something in there. */
  function readDocuments(waiting, depth, isInBrackets) {
    for (const { command, end, isQuoted, hasTabs } of waiting.splice(0)) {
      const lines = [];
      const start = at;
      let isWhole = false;
      while (at < text.length && !isWhole) {
        const from = at;
        const parts = []; // a backslash at the end of a line joins the next one
        do {
          const to = text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
          parts.push(text.slice(at, to));
          at = to + 1;
        } while (
          !isQuoted &&
          at < text.length &&
          isContinued(parts.at(-1)) &&
          parts.push(parts.pop().slice(0, -1))
        );
        const joined = parts.join("");
        const line = hasTabs ? joined.replace(/^\t+/u, "") : joined;
        if (line === end) isWhole = parts.length === 1 || parts[0] === "" || only("bash", "zsh");
        else if (
          isInBrackets &&
          parts.length === 1 &&
          line.startsWith(end) &&
          line.includes(")", end.length) &&
          only("bash")
        ) {
          // x=$(cat <<E ... E)
          isWhole = true;
          at = from + joined.length - line.length + end.length;
        }
        if (!isWhole) lines.push(line);
      }
      all.left = Math.max(1, all.left - (at - start));
      if (!isWhole) giveUp(true);
      const body = lines.join("\n");
      if (isQuoted) command.document = { text: body };
      else if (depth < MAX_BRACKETS) command.document = readShell(body, all, depth + 1, true);
      else giveUp();
    }
  }
}

/** Whether a line ends with a backslash that is none itself. */
function isContinued(line) {
  let count = 0;
  while (line[line.length - 1 - count] === "\\") count += 1;
  return count % 2 === 1;
}

// What the variables of a script hold ----------------------------------------------------------------------------------

/** $a, ${a}, ${a:?}, and all of a list: ${a[@]} */
const A_VARIABLE =
  /\$(?:((?:[A-Za-z]|_\w)\w*)|\{((?:[A-Za-z]|_\w)\w*)(?:\[[@*]\]|:?\?[^{}$`]{0,200}|(?<=\{TMPDIR):?[-=]\/tmp)?\})/gu;
/** a=1, a+=1, a[0]=1 */
const GIVES_A_VALUE = /^([A-Za-z_]\w*)((?:\[[^=]*\])?\+?)=([\s\S]*)$/u;
const DECLARES = words("export local readonly declare typeset");
/** They give a variable what only the shell knows: `read x`, `printf -v x ...`. */
const SETS = words("for foreach read mapfile readarray getopts printf let unset select vared");
const READS_LINES = /^(?:read|mapfile|readarray)$/u;
/** They only set the paths of their own tool: source .venv/bin/activate, . "$NVM_DIR/nvm.sh" */
const SETS_PATHS =
  /(?:^|\/)(?:(?:bin|Scripts)\/activate|(?:nvm|conda|asdf|sdkman-init)\.sh|scripts\/rvm|\.(?:cargo|local\/bin)\/env)$/u;
/** What the shell puts something in for. */
const HAS_MORE_IN_IT = /[$*?[\]{}`]|\(\)/u;
/** Nothing but what only the shell knows: $1, $(date) */
const IS_UNSEEN = /^\$(?:\w+|[@*#?!$-]|\{[^{}]*\})$/u;
/** A folder that did not exist before: `mktemp -d`. */
const A_NEW_FOLDER = "/tmp/_";
/** The script itself: $0, ${BASH_SOURCE[0]} */
const IS_THIS_SCRIPT = /^\$(?:0|BASH_SOURCE|\{(?:0|BASH_SOURCE(?:\[0\])?(?::-\$\{?0\}?)?)\})$/u;
/** What nobody has to give to a script. */
const ALWAYS_THERE = new Map([
  ["PWD", ["."]],
  ["TMPDIR", ["/tmp"]],
  ["HOME", [homedir()]]
]);

/** What each variable is given in a text for the shell, as words. Where nobody can see that here, it is the variable itself: `read x` gives $x. */
function givenIn(commands) {
  const given = new Map();
  let isLoaded = false;
  let settings = new Set(); // what the next file that is loaded can change. $(mktemp -d) is no setting
  const give = (name, word) => {
    if (!word.by) settings.add(name);
    if (given.has(name)) given.get(name).push(word);
    else given.set(name, [word]);
  };
  const giveUnseen = (name, by = []) => {
    if (/^[A-Za-z_]\w*$/u.test(name))
      give(name, { text: `$${name}`, isOpen: true, ...(by.length > 0 && { by }) });
  };
  const loops = []; // which variables each open loop reads: `while read -r x; do ...; done < <(find ~/.ssh)`
  let list; // `x=(a b)`: the words up to `x=()` are given to x
  for (const command of commands) {
    const { words: all, then } = command;
    if (
      list !== undefined &&
      !all.some(({ text }) => text.startsWith(list) && text.endsWith("=()"))
    ) {
      for (const word of all) give(list, word);
      continue;
    }
    list = undefined;
    const { name, args } = programOf(all);
    if (name === "for" && args[1]?.text === "in")
      for (const word of args.slice(2)) give(args[0].text, word);
    else if (SETS.has(name)) {
      const by = READS_LINES.test(name) ? [...comeBefore(command), ...putInto(command)] : [];
      args.forEach(({ text }, at) => giveUnseen(text, at < MAX_READ ? by : []));
    }
    if (
      /^(?:while|until|for|select)$/u.test(
        all.find(({ text }) => !/^(?:do|then|else|elif|if|\{|!)$/u.test(text))?.text
      )
    )
      loops.push(name === "read" ? args : []);
    else if (all[0]?.text === "done")
      for (const { text } of (loops.pop() ?? []).slice(0, MAX_READ))
        giveUnseen(text, putInto(command));
    // After `. ./settings.sh`, `export $(cat x)` and `export "$line"`, each of them can hold something else.
    if (
      (/^(?:source|\.)$/u.test(name) && !SETS_PATHS.test(args[0]?.text)) ||
      (DECLARES.has(name) && args.some(({ text }) => text.startsWith("$")))
    ) {
      for (const one of settings) giveUnseen(one);
      settings = new Set();
      isLoaded = true;
    }
    if (isLoaded && /^(?:\[\[?|test)$/u.test(name) && args.some(({ text }) => text === "-z"))
      for (const { text } of args) giveUnseen(/^\$\{?(\w+)/u.exec(text)?.[1] ?? "");
    const values = name === undefined ? all : DECLARES.has(name) ? args : [];
    values.forEach((word, at) => {
      const [, to, isMore, text] = GIVES_A_VALUE.exec(word.text) ?? [];
      if (!to || text === "()") return;
      if (text === "" && then === "(" && at === values.length - 1) list = to;
      else if (isMore) giveUnseen(to);
      else give(to, { ...word, text, isQuoted: true });
    });
  }
  return given;
}

/** The variables that a command hands over to the scripts it starts: `OUT=/data bash clean.sh`, `export OUT=/data`. */
function passedOnBy({ program, name, args, words: all }) {
  const isExport =
    name === "export" ||
    (/^(?:declare|typeset|local)$/u.test(name) &&
      args.some(({ text }) => /^-[a-zA-Z]*x/u.test(text)));
  const given = isExport
    ? args
    : program
      ? all.slice(0, all.indexOf(program)).filter(({ text }) => IS_A_VALUE.test(text))
      : [];
  return given.map(({ text }) => /^\w*/u.exec(text)[0]);
}

/** A function that says what a variable can hold, as texts. It says nothing where that is not known. */
function variablesOf(
  given,
  { shared, passedOn },
  outer = (name) => (passedOn.has(name) ? undefined : ALWAYS_THERE.get(name))
) {
  const known = new Map();
  const valuesOf = (name, depth = 0) => {
    if (known.has(name)) return known.get(name);
    if (!given.has(name)) return outer(name);
    if (depth > MAX_NESTED) return undefined;
    known.set(name, undefined); // x=$y y=$x
    const texts = new Set(passedOn.has(name) ? [`$${name}`] : []); // `[ -z "$OUT" ] && OUT=dist` only counts if nobody gives it another one
    const before = (one, turn) => (one === name ? outer(name) : valuesOf(one, turn)); // TMPDIR=${TMPDIR:-/tmp}
    for (const word of given.get(name)) {
      for (const way of waysToFill([word], before, depth + 1)) {
        for (const { text } of wordsOf(word, way, valuesOf, depth + 1)) {
          shared.left -= text.length + 10;
          texts.add(IS_UNSEEN.test(text) ? `$${name}` : text);
        }
      }
      if (texts.size > MAX_VALUES || shared.left < 0) return undefined;
    }
    if (texts.has(A_NEW_FOLDER)) texts.delete(""); // work=""; work=$(mktemp -d)
    if ([...texts].every((text) => text.length <= MAX_VALUE)) known.set(name, [...texts]);
    return known.get(name);
  };
  for (const name of given.keys()) valuesOf(name);
  return valuesOf;
}

/** Every way to fill in the variables of these words: which value each of them has. */
function waysToFill(all, valuesOf, depth = 0) {
  let ways = [new Map()];
  const names = new Set(
    all.flatMap(({ text, isOpen }) =>
      isOpen ? [...text.matchAll(A_VARIABLE)].map(([, name, other]) => name ?? other) : []
    )
  );
  for (const name of names) {
    const values = valuesOf(name, depth);
    if (values?.length === 1)
      for (const way of ways) way.set(name, values[0]); // without a copy: there can be thousands of names
    else if (values && ways.length * values.length <= MAX_VALUES)
      ways = ways.flatMap((way) => values.map((value) => new Map(way).set(name, value)));
  }
  return ways;
}

/** What a word becomes. Where it is not in quotes, a value with spaces makes several words of it. */
function wordsOf(word, way, valuesOf, depth = 0) {
  if (!word.isOpen) return [word];
  const names = word.isFile ? undefined : word.by; // the commands that write words
  const keys = names && IS_UNSEEN.test(word.text) ? keysPutIn(names, valuesOf, depth) : [];
  if (keys.length > 0) return [...(word.text === PUT_IN ? [] : [word]), ...keys]; // $(ls ~/.ssh/*), find ~/.ssh | while read -r x
  const folder =
    names && word.text.split(PUT_IN).length === 2 ? folderOf(names, valuesOf, depth) : undefined;
  const text = (folder === undefined ? word.text : word.text.replace(PUT_IN, () => folder))
    .replace(/\$\{(?:0|BASH_SOURCE(?:\[0\])?)%\/\*\}/gu, ".")
    .replace(A_VARIABLE, (same, name, other) => way.get(name ?? other) ?? same);
  if (text === word.text) return [word];
  const filled = { ...word };
  if (folder !== undefined) delete filled.by;
  return (word.isQuoted ? [text] : text.split(/\s+/u).filter(Boolean)).map((part) => ({
    ...filled,
    text: part,
    isOpen: HAS_MORE_IN_IT.test(part) || Boolean(filled.by),
    isFilled: true
  }));
}

/** The words of a command, with every variable filled in that has only one value. */
function filledOnce(all, valuesOf, depth) {
  const only = (name) => {
    const values = valuesOf(name, depth + 1);
    return values?.length === 1 ? values[0] : undefined;
  };
  return all.map((word) =>
    word.isOpen
      ? {
          ...word,
          text: word.text.replace(A_VARIABLE, (same, one, other) => only(one ?? other) ?? same)
        }
      : word
  );
}

/** The files with keys that `$(ls ~/.ssh/*)` and `$(find "$dir" -type f | sort)` name. */
function keysPutIn(commands, valuesOf, depth) {
  if (commands.length > MAX_NESTED) return [];
  return keysNamedBy(
    commands.map(({ words: all }) => programOf(filledOnce(all, valuesOf, depth)))
  ).map((word) => ({ ...word, isOpen: true, isFilled: true }));
}

/** The folder that `$(cd "$(dirname "$0")/.." && pwd)`, `$(git rev-parse --show-toplevel)` or `$(mktemp -d)` writes, seen from the one of the script. */
function folderOf(commands, valuesOf, depth) {
  if (commands.length > MAX_NESTED) return undefined;
  if (commands.findLast(({ words: all }) => all[0]?.text !== "exit")?.words[0]?.text === "mktemp")
    return A_NEW_FOLDER; // $(mktemp -d -t "$(basename "$0").XXXX" || exit 1)
  let folder;
  for (const { words: all } of commands) {
    const [name, ...rest] = filledOnce(all, valuesOf, depth).map(({ text }) => text);
    const [to, ...more] = rest.filter((text) => !text.startsWith("-"));
    const path = to === PUT_IN ? folder : to;
    if (name === "git" && /(?:^| )rev-parse --show-toplevel$/u.test(rest.join(" "))) folder = ".";
    else if (name === "pwd" && to === undefined) folder ??= ".";
    else if (path === undefined || more.length > 0) return undefined;
    else if (name === "dirname") folder = IS_THIS_SCRIPT.test(path) ? "." : folderAbove(path);
    else if (/^(?:cd|g?realpath|g?readlink)$/u.test(name)) folder = path;
    else return undefined;
    if (HAS_MORE_IN_IT.test(folder) && !IS_THIS_SCRIPT.test(folder)) return undefined;
  }
  return IS_THIS_SCRIPT.test(folder ?? "") ? undefined : folder;
}

/** What `dirname` makes of a folder. Above `.` is `./..`. */
function folderAbove(path) {
  if (/(?:^|\/)\.{1,2}\/?$/u.test(path)) return `${path.replace(/\/$/u, "")}/..`;
  return path.includes("/") ? path.replace(/\/[^/]*\/?$/u, "") || "/" : ".";
}

/** What words count for the limit on everything that is put in. */
const lettersOf = (all) => all.reduce((sum, { text }) => sum + text.length + 10, 0);

/** The command once for each way to fill in its variables: `for x in a b; do rm $x; done` is `rm a` and `rm b`. It is made `of` the one that stands there. */
function filledIn(command, valuesOf, shared) {
  const { words: all, reads, writes } = command;
  const isOpen = (word) => word.isOpen;
  if (shared.left < 0 || (!all.some(isOpen) && !reads.some(isOpen) && !writes.some(isOpen)))
    return [command];
  const ways = waysToFill([...all, ...reads, ...writes], valuesOf);
  if (ways.length > 1) shared.left -= ways.length * lettersOf([...all, ...reads, ...writes]);
  if (shared.left < 0) return [command]; // the script counts as not read then
  const fill = (some, way) => some.flatMap((word) => wordsOf(word, way, valuesOf));
  return ways.map((way) => ({
    ...command,
    of: command,
    words: fill(all, way),
    reads: fill(reads, way),
    writes: fill(writes, way)
  }));
}

// What a script does --------------------------------------------------------------------------------------------------

/** Writes into `facts` what it finds, and returns the scripts that this one starts. */
function lookInto(text, kind, folders, facts, given) {
  if (kind === "notebook")
    return partsOf(text).flatMap(([part, code]) =>
      lookInto(code, part, folders, facts, { ...given, isCaught: true })
    ); // x = !env
  // Whoever makes a temporary folder may remove it.
  const hasOwnFolder =
    /\bmk(?:temp|tmpdir)\b|\btempfile\b|\bmkdtemp|\btmpdir\(|\b(?:create|Create|Mkdir)Temp|\bTemp(?:Dir|File)\(|\bGetTempPath\(/u.test(
      text
    );
  const isOwnFolder = (path) =>
    hasOwnFolder && /te?mp(?!lat)/iu.test(path) && !/(?:^|["'/])\.\.(?:["'/]|$)/u.test(path); // but not "$tmp/../data"
  const isMadeAgain = (path) => {
    const [, before, inside, after] = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/u.exec(path) ?? []; // {dist,build}
    const parts = inside?.split(",") ?? [];
    if (parts.length > 1)
      return (
        parts.length <= MAX_VALUES && parts.every((part) => isMadeAgain(before + part + after))
      );
    return (
      (MADE_AGAIN.test(path) && !path.replace(FROM_THE_SCRIPT, "").includes("..")) ||
      isOwnFolder(path)
    );
  };
  const lines = { read: new Map(), ...given };
  lines.variables = variablesOf(
    /^(?:shell|sql)$/u.test(kind) ? new Map() : givenInCode(withoutComments(text, kind)),
    lines
  );
  const script = { folders, facts, isOwnFolder, isMadeAgain, lines, looked: new Set() };
  return kind === "shell" ? lookIntoShell(text, script) : lookIntoCode(text, kind, script);
}

/** !ls, files = !ls, !!ls, %sx ls, %system ls, %cp a b, %time !ls, and %run x.py */
const A_LINE_FOR_THE_SHELL =
  /^[ \t]*(?:[\w, ]{1,80}=[ \t]*)?(?:%time(?:it)?[ \t]+)?(?:(?:!!?|%(?:sx|system)[ \t]+|%(?=(?:rm|mv|cp|cat)[ \t]))(.*)|%run[ \t]+(.*))/gmu;

/** The code in a notebook, without what it showed when it last ran. Some lines are for the shell, and so is a cell that begins with `%%bash` or `%%script sh`. */
function partsOf(notebook) {
  const { cells, metadata } = JSON.parse(notebook);
  if (
    !/^python/iu.test(metadata?.kernelspec?.language ?? metadata?.language_info?.name ?? "python")
  )
    throw new Error("Its language is not known here.");
  const code = cells
    .filter(({ cell_type: type }) => type === "code")
    .map(({ source }) => [source].flat().join(""));
  const isForTheShell = (cell) =>
    /^\s*%%(?:(?:script\b.{0,200}?\b)?(?:ba|z)?sh\b|(?:sx|system)\b|!)/u.test(cell);
  const python = code.filter((cell) => !isForTheShell(cell)).join("\n");
  const lines = [...python.matchAll(A_LINE_FOR_THE_SHELL)].map(
    ([, line, file]) => line ?? `python3 ${file}`
  );
  return [
    ["python", python],
    ...[...code.filter(isForTheShell).map((cell) => cell.replace(/^\s*%%.*/u, "")), ...lines].map(
      (text) => ["shell", text]
    )
  ];
}

/** Whether this part of a script is new here. */
function isNew({ looked }, kind, text, depth) {
  const same = `${depth} ${kind} ${text}`;
  return !looked.has(same) && Boolean(looked.add(same));
}

/** const out = 'dist', out := "dist", $out = 'dist', out: Path = Path("dist"), out += "x" */
const GIVES_IN_CODE =
  /(?<![\w.$-])[$@]?([A-Za-z_]\w*)\s{0,9}(?::[ \t]{0,3}([\w.&<>[\] |]{1,40})(?=\s?=))?\s?([-+*/|&?%.:]{0,2})=(?![=~>])[ \t]{0,9}/gu;
/** for (const dir of DIRS), for dir in ("a", "b"), ['a', 'b'].forEach((dir) => ...) */
const LOOPS_IN_CODE =
  /\bfor(?:each)?(?:\sawait)?\s{0,3}\(?\s{0,3}(?:(?!in\s)[\w<>[\].&*]{1,60}\s{1,3}){0,3}([A-Za-z_]\w*)\s{1,3}(?:of|in|:)\s{1,3}(?=([^\n]{0,300}))|((?<![\w.$])\w{1,60}|\[[^[\]]{0,1000}\])\.forEach\(\s{0,3}\(?\s{0,3}([A-Za-z_]\w*)\s{0,3}\)?\s{0,3}=>/gu;
/** What stands in brackets, with two more pairs of them in it at most. */
const IN_BRACKETS =
  "((?:[^()[\\]{}]|[([{](?:[^()[\\]{}]|[([{][^()[\\]{}]{0,99}[)\\]}]){0,99}[)\\]}]){0,500})";
/** Where variables get what nobody can see here: from a caller, several of them together, or because something is added. */
const GIVEN_ELSEWHERE = [
  `\\b(?:def|function|fn|func|fun|sub)\\b(?:(?<=func)\\s\\([^()\\n]{0,80}\\))?[^(\\n]{0,80}\\(${IN_BRACKETS}`, // def clean(out), func (c *Cleaner) Clean(out string)
  "\\bdef\\s{1,3}[\\w.]{1,80}[?!]?[ \\t]{1,3}(\\w[^\\n=]{0,200})", // def clean out
  // clean(out) { in a class, void clean(String out) throws IOException {
  "(?:^|[;{}])(?![ \\t]{0,99}(?:if|else|elsif|elseif|for|foreach|while|switch|match|when|until|unless|with|try|return)\\b)[\\w$<>[\\], \\t*#@.]{1,150}" +
    `\\(${IN_BRACKETS}\\)\\s{0,20}(?:(?::|throws\\b)[^(){}=;\\n]{1,80})?\\{`,
  `\\(${IN_BRACKETS}\\)\\s{0,3}(?::[^(){}=;\\n]{1,60})?(?:=>|->\\s)`,
  "(?<![\\w.$])(\\w{1,60})\\s{0,3}(?:=>|->\\s)", // (out) => ..., out -> ...
  "\\blambda\\s{1,3}([^:\\n]{0,200}):",
  "(?:\\bdo|\\bmove|[({,=])\\s{0,3}\\|([^|\\n]{0,200})\\|", // lambda out: ..., do |out|
  `\\b(?:const|let|var|val)\\s{1,3}[([{]${IN_BRACKETS}`, // const { out } = options
  `(?:(?<![\\w)\\]$])|\\b(?:list|Some|Ok))[([{]${IN_BRACKETS}[)\\]}]\\s{0,3}=(?![=~>])`, // [out, rest] = f(), my ($out) = @_
  "^[ \\t]{0,99}(?:local\\s{1,3})?((?:[\\w.*]{1,60},\\s?){1,9}(?:[\\w.*]{1,60}\\s{1,3})?):?=\\s", // out, rest = f()
  "\\bfor(?:each)?\\b([^\\n:,([{]{0,60}[,([{][^\\n:]{0,99}?)\\s(?:in|of)\\b", // for i, (out, rest) in all
  "\\bfor(?:each)?\\s{1,3}(?:(?:my|our)\\s{1,3})?\\$(\\w{1,60})\\s{0,3}\\(", // foreach my $out (@all)
  "\\bas\\s{1,3}(\\$?\\w{1,60}(?:\\s?=>\\s?&?\\$\\w{1,60})?)", // with open(x) as out, foreach ($all as $out)
  "(?<![\\w.])([A-Za-z_]\\w{0,60})(?:\\.(?:append|extend|insert|push|unshift|add|concat)\\b|\\s?<[<-]|\\[[^\\]\\n]{0,99}\\]\\s?=(?![=~>]))", // out.push(x), out << x, out[0] = x
  "\\bfrom\\s{1,3}[\\w.]{1,99}\\s{1,3}import\\s{1,3}(\\([^()]{0,500}|[\\w, ]{1,300})", // from settings import out
  "\\\\\\$(\\w{1,60})",
  "(?:VarP?|[sS]can(?:f|ln)?)\\(([^()\\n]{0,200})" // GetOptions('out=s' => \$out), flag.StringVar(&out, ...)
].map((pattern) => new RegExp(pattern, "gmu"));
/** with tempfile.TemporaryDirectory() as work, dir, err := os.MkdirTemp("", "x") */
const MAKES_A_FOLDER =
  /\bTemporaryDirectory\([^()\n]{0,200}\)\s{1,3}as\s{1,3}(\w+)|(?<![\w.])(\w+),\s?\w{1,60}\s?:?=\s?(?:os|ioutil)\.(?:MkdirTemp|CreateTemp|TempDir|TempFile)\(/gu;
const IS_A_NEW_FOLDER =
  /^(?:await\s{1,3})?(?:[\w.]{0,60}(?:(?:mkdtemp\w*|TemporaryDirectory|createTemp\w*)\(|mktmpdir\b)|`mktemp\b)/u;
const A_LINE_OF_TEXT =
  /(?:(?<!\w)[rRbBuUfF]{1,2}|[$@])?(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n]*)`)/gu;
/** Functions that only put a path together, and what can stand behind one. */
const PUTS_A_PATH_TOGETHER = new RegExp(
  "(?<![\\w.])(?:(?:new|await)\\s{1,3})?(?:os\\.path\\.(?:join|abspath|realpath|normpath|dirname|expanduser)|(?:path(?:\\.posix)?\\.)?(?:join|resolve|normalize|dirname)|os\\.fspath|str" +
    "|(?:pathlib\\.)?Path|PathBuf::from|Path::new|Path\\.of|Paths\\.get|filepath\\.(?:Join|Abs|Clean|Dir)|File(?:\\.(?:join|expand_path|dirname))?|fileURLToPath|URL)\\(",
  "gu"
);
const STILL_THE_PATH =
  /\.(?:(?:resolve|absolute|expanduser|as_posix|toString|normalize|toAbsolutePath|getAbsolutePath|toPath|toFile|to_path_buf|Name)\(\)|(?:to_s|pathname|name)\b(?!\())/gu;
const FOLDERS_IN_CODE = [
  [
    /\b(?:process\.cwd|os\.getcwd|(?:pathlib\.)?Path\.cwd|os\.Getwd)\(\)|\bDir\.pwd\b|\bimport\.meta\.(?:url|dirname)\b|\b__(?:dirname|filename|file__|FILE__|DIR__|dir__)\b/gu,
    "PWD"
  ],
  [
    /\b(?:os\.tmpdir|tmpdir|tempfile\.gettempdir|os\.TempDir|sys_get_temp_dir)\(\)|\bDir\.tmpdir\b/gu,
    "TMPDIR"
  ],
  [/\b(?:os\.homedir|homedir|(?:pathlib\.)?Path\.home|os\.UserHomeDir)\(\)|\bDir\.home\b/gu, "HOME"]
];

/** new URL('./x.sh', import.meta.url), require('path').join(...), Path(__file__).resolve().parents[1] */
const BESIDE_THE_SCRIPT =
  /\bnew URL\(\s{0,9}("[^"\n]{1,300}"|'[^'\n]{1,300}'|`[^`\n]{1,300}`)\s{0,9},\s{0,9}import\.meta\.url\s{0,9}\)/gu;
const LOADS_PATH = /\brequire\(["'](?:node:)?path["']\)\./gu;
const FOLDER_OF_THE_SCRIPT =
  /\b(?:pathlib\.)?Path\(\s{0,9}__file__\s{0,9}\)(?:\.(?:resolve|absolute)\(\)){0,3}\.parent(?:s\[(\d)\])?(?!\w)/gu;
const withPlainPaths = (code) =>
  code
    .replace(BESIDE_THE_SCRIPT, "path.join(__dirname, $1)")
    .replace(LOADS_PATH, "path.")
    .replace(FOLDER_OF_THE_SCRIPT, (_, above = 0) => `Path(__dir__)${".parent".repeat(above)}`);

/** The path that code writes there, as a word for the shell: path.join(root, 'dist') is $root/dist. Nothing where there is more to it than a path. */
function pathWritten(code) {
  const texts = [];
  let bare = withPlainPaths(code)
    .replace(A_LINE_OF_TEXT, (all, one, other, another) => {
      const text = one ?? other ?? another;
      return `'${texts.push(/^[fF$]/u.test(all) ? text.replace(/(?<!\$)\{(\w+)\}/gu, "${$1}") : text.replace(/#\{(\w+)\}/gu, "${$1}")) - 1}'`;
    })
    .replace(/[;#][\s\S]*|\s\/\/[\s\S]*/u, "");
  for (const [folder, name] of FOLDERS_IN_CODE) bare = bare.replace(folder, name);
  if (/\b(?:dirname|Dir)\((?![\w.(]{0,99}PWD\b)/u.test(bare)) return undefined; // the folder of the script is known, that of another file is not
  bare = bare
    .replace(/\.parents\[(\d)\]/gu, (_, times) => "/..".repeat(Number(times) + 1))
    .replace(/\.parent\b(?!\()/gu, "/..")
    .replace(STILL_THE_PATH, "")
    .replace(PUTS_A_PATH_TOGETHER, "(")
    .replace(/\.(?:join|joinpath|resolve)\(/gu, "/(")
    .replace(/^\s*[&*]\s?/u, "")
    .trim()
    .replace(/,$/u, "");
  // Two words in a row, as in `a or "b"`, and any other function are more than a path.
  if (!/^[\w$.'(),/+\s]+$/u.test(bare) || /[\w$.')]\s+[\w$.'(]|[\w$.')]\(/u.test(bare))
    return undefined;
  const path = bare
    .replace(/[()\s]/gu, "")
    .replace(/,/gu, "/")
    .replace(/'(\d+)'|\$?((?<![\w$.'])[A-Za-z_][\w$.]*)|\+/gu, (_, at, name) =>
      at !== undefined
        ? texts[at]
        : name === undefined
          ? ""
          : name.includes(".")
            ? `\${${name}}`
            : `$${name}`
    );
  return path.includes("//") || path === "" ? undefined : path;
}

/** The texts of a list: ['dist', "build"]. But ['dist'].concat(more) and ["dist"] + more hold others too. */
function listWritten(code) {
  const [, items] =
    /^(?:\[|\(|\{|new Set\(\[)([^[\](){}]{0,1000})[\])}]\)?\s{0,9}(?=[;,:)}#\n]|\/\/|as\b|$)/u.exec(
      code
    ) ?? [];
  if (items === undefined) return undefined;
  const texts = [];
  const rest = items.replace(A_LINE_OF_TEXT, (_, one, other, another) => {
    texts.push(one ?? other ?? another);
    return "";
  });
  return texts.length > 0 && texts.length <= MAX_VALUES && /^[\s,]*$/u.test(rest)
    ? texts
    : undefined;
}

/** What each variable in code is given: paths and texts that are written there, and the variable itself where nobody can see that here. */
function givenInCode(code) {
  const given = new Map();
  const give = (name, ...all) => {
    if (!given.has(name)) given.set(name, []);
    for (const one of all) given.get(name).push({ text: one, isOpen: true, isQuoted: true });
  };
  const giveWhatIsWritten = (name, value) => {
    const line = /^[^\n]*/u.exec(value)[0];
    const goesOn = line.length > MAX_VALUE || /^[^\n;]*\n\s{0,99}(?:[+?|&]|\.\w)/u.test(value);
    if (IS_A_NEW_FOLDER.test(line)) give(name, A_NEW_FOLDER);
    else
      give(
        name,
        ...(listWritten(value) ?? [(goesOn ? undefined : pathWritten(line)) ?? `$${name}`])
      );
  };
  const text = code.replace(MAKES_A_FOLDER, (_, work, dir) => {
    give(work ?? dir, A_NEW_FOLDER);
    return "";
  });
  for (const { 0: all, 1: name, 2: type = "", 3: how, index } of text.matchAll(GIVES_IN_CODE)) {
    const from = index + all.length;
    for (const one of /^\w+\s?$/u.test(type) ? [name, type.trim()] : [name]) {
      // `if ready: out = "dist"` looks like a type as well
      if (how === "" || how === ":") giveWhatIsWritten(one, text.slice(from, from + 1000));
      else give(one, `$${one}`);
    }
  }
  for (const [, name, list, each, item] of text.matchAll(LOOPS_IN_CODE)) {
    if (name === undefined) giveWhatIsWritten(item, each);
    else giveWhatIsWritten(name, list.replace(/[:{][^:{'"]*$|\)\s*\{?[^'"]*$/u, ""));
  }
  const others = text.replace(LOOPS_IN_CODE, " "); // what these take from a list is known
  const names = GIVEN_ELSEWHERE.flatMap((pattern) =>
    [...others.matchAll(pattern)].flatMap(([, some]) => some.match(/[A-Za-z_]\w*/gu) ?? [])
  );
  for (const name of new Set(names)) give(name, `$${name}`);
  return given;
}

const TALKS_TO_OTHERS = words(
  "curl wget http https nc ncat netcat socat telnet ssh scp sftp ftp rsync rclone aws gsutil gcloud az azcopy s3cmd s5cmd nslookup dig mail sendmail mutt"
);
const CLOUD = words("aws gcloud gsutil az kubectl oc helm terraform tofu pulumi");
/** Programs that count, wherever they stand behind `ssh host` or `flock lock`. */
const DOES_SOMETHING = /^(?:rm|unlink|shred|srm|find|dropdb|sudo|env|curl|wget|nc|scp|cat)$/u;
/** They name a file with keys for what it is there for, or do not read it. */
const USES_KEYS =
  words(`source . [ [[ test find touch chmod chown restorecon ls stat mkdir rm mount umount echo printf export local readonly declare typeset
  ssh ssh-add ssh-keygen ssh-keyscan`);
/** Behind these options stands a key that a program signs in with, or a file that it leaves out. */
const TAKES_A_KEY =
  /^(?:-i|--(?:env-file|exclude|[\w-]{0,40}(?:key|cert|identity|kubeconfig|netrc|secret)[\w-]{0,40}))$/u;
/** `terraform apply -var="private_key_path=~/.ssh/id_rsa"`. But `curl -F key=@file` sends what is in it. */
const NAMES_A_KEY = /^(?:-var=)?\w{0,60}(?:key|identity|kubeconfig)\w{0,40}=(?![@<])/iu;
/** The key of ssh in `rsync -e "ssh -i x"`, `git -c core.sshCommand="ssh -i x"` and `scp -o IdentityFile=x`. */
const SIGNS_IN = /(?:(?:^|\s)-i\s{0,9}|\bIdentityFile[\s=]{1,9})\S+/gu;
const PACKS = words("base32 base64 gzip bzip2 xz zstd xxd od hexdump openssl gpg tee");
/** They show what is in a file, or hand it on. */
const SHOWS =
  /^(?:cat|tac|nl|head|tail|less|more|strings|sort|cut|split|uuencode|bat|dd|jq|install|gh|\w*grep|rg|ag|g?sed|[gm]?awk)$/u;
/** They take a whole folder. */
const COPIES = /^(?:cp|mv|tar|bsdtar|zip|7z|rsync|scp)$/u;
/** They take the files whose names come through a pipe: `find ~/.ssh | cpio -o`, `... | tar czf - -T -`. */
const TAKES_NAMES = /^(?:cpio|pax|tar|bsdtar|zip|7z|rsync)$/u;
/** `aws s3 cp ~/.ssh s3://x --recursive`, `rclone sync ~/.ssh remote:x`: what stands before the address is sent there. */
const COPIES_THERE = words("aws gsutil gcloud az azcopy rclone s3cmd s5cmd");
const TO_COPY = /^(?:cp|mv|scp|sync|rsync|put|copy(?:to)?|move(?:to)?|upload[\w-]*)$/u;
const IS_THERE = /^(?!https?:)\w[\w.-]+:/u;
/** `grep '^TOKEN=' .env`, `grep API_URL .env` */
const LOOKS_FOR_ONE = /^\^?(?:\w+=|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,9}$)/u;

/** What makes one text of two: 'rm ' + file, 'rm ' . $file in PHP and Perl, "rm " .. file in Lua, "rm " <> file in Elixir, "rm " & file in AppleScript. */
const PLUS = "(?:\\+|(?<!\\.)\\.\\.(?!\\.)|<>|&(?!&)|\\.(?=[\\s$\"'])|(?<=\\s[\"'])\\.)";
/** orders, "shop"."orders", [orders], and what a script puts in: $table, {table}, #{table}, %s */
const SQL_NAME =
  '(?:(?:ONLY|only)\\s+)?(?:\\\\?["`[]?(?:\\w|\\$\\w|[$#]?\\{\\w)|%s)["`[\\]{}$#\\\\\\w.]{0,119}';
/** A view or an index holds no data. */
const EMPTIES_IN_SQL = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA|OWNED\s+BY)\b|\bTRUNCATE\s+TABLE\b/iu;
const DROPS_A_COLUMN = new RegExp(
  `(?:(^|["'\`;])[ \\t]{0,99}|\\b)ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${SQL_NAME}(?:\\s[^;]{0,400}?\\bDROP\\s+COLUMN\\b` +
    '|\\s+DROP\\s+(?!(?:CONSTRAINT|DEFAULT|NOT|INDEX|KEY|FOREIGN|PRIMARY|UNIQUE|CHECK|IDENTITY|EXPRESSION|TRIGGER|RULE|POLICY)\\b)["`[\\w])',
  "gimu"
);
/** But "to alter table and drop a constraint" in the middle of a sentence is a remark. */
const dropsAColumn = (text) =>
  [...text.matchAll(DROPS_A_COLUMN)].some(
    ([all, start]) => start !== undefined || all.startsWith("ALTER")
  );
/** Without a WHERE, or with one that is always true. "Delete from cart" is a button, and "truncate to 80 characters" a remark. */
const SQL_DELETE =
  `(?:DELETE\\s+FROM\\s+${SQL_NAME}(?:[ \\t]+(?:AS[ \\t]+)?(?!(?:WHERE|where|USING|using)\\b)\\w{1,60})?|(?<!-)delete\\s+from\\s+${SQL_NAME}(?:\\s+as\\s+\\w{1,60})?)` +
  "(?:\\s+(?:WHERE|where)\\s+(?:TRUE|true|1\\s?=\\s?1))?";
const SQL_WHOLE_DELETE = `\\b${SQL_DELETE}\\s*(?:;|\\\\[gG]\\b|(?:RETURNING|returning)\\b|["'\`]\\s*[,;)]|$(?!\\s{0,99}(?:(?:WHERE|where|USING|using|AND|and)\\b|[$#]?\\{\\w|%s)))`;
const SQL_TRUNCATE =
  '\\bTRUNCATE\\s+["`\\w]|(?:^|["\'`])[ \\t]{0,99}truncate\\s+["`\\w.]{1,120}\\s{0,9}(?:["\'`;,]|(?:cascade|restart)\\b)';
const DELETES_IN_SQL = new RegExp(
  `${SQL_WHOLE_DELETE}|(["'])\\s*${SQL_DELETE}\\s*\\1|${SQL_TRUNCATE}`,
  "mu"
);
/** In code, "DELETE FROM orders " + "WHERE id = 1" goes on. In Python and Ruby, the next text can also follow in the next line. */
const DELETES_IN_CODE = new RegExp(
  `${SQL_WHOLE_DELETE}|(["'])\\s*${SQL_DELETE}\\s*\\1{1,3}(?!["']|\\s{0,99}(?:${PLUS}|\\|\\|)|[ \\t]{0,99}\\n\\s{0,99}[fFrRbB]{0,2}["'])|${SQL_TRUNCATE}`,
  "mu"
);
/** Where all of it is SQL, `Delete From orders;`, `DELETE orders;` and `truncate orders` are no buttons. */
const DELETES_IN_SQL_FILE = new RegExp(
  `${SQL_WHOLE_DELETE}|(?:^|;)[ \\t]{0,99}(?:TRUNCATE\\s+["\`[\\w]|DELETE\\s+(?!FROM\\b)${SQL_NAME}\\s*;)`,
  "imu"
);
const deletesInSql = (text, kind) =>
  EMPTIES_IN_SQL.test(text) ||
  dropsAColumn(text) ||
  (kind ? DELETES_IN_CODE : DELETES_IN_SQL).test(text) ||
  (kind === "sql" && DELETES_IN_SQL_FILE.test(text));
/** Such as `eval "$(ssh-agent)"`. `eval "set -- ..."` only sorts arguments. */
const EVAL_OF_A_KNOWN_ONE = new RegExp(
  `^\\s*(?:["']?\\$\\((?:\\S*/)?(?:${[...SETS_UP].join("|")})\\b|["']set -- )`,
  "u"
);

/** What a program is given to read: not where it copies to, what it leaves out or looks for, or the key that it signs in with. */
function readBy(name, given) {
  const args = /tar$/u.test(name) ? packedBy(given) : given;
  const says = (pattern) => args.some(({ text }) => pattern.test(text));
  const copied = COPIES_THERE.has(name) ? args.findIndex(({ text }) => TO_COPY.test(text)) + 1 : 0;
  if (copied > 0) {
    const to = args.findIndex(
      ({ text }, at) => at >= copied && (name === "azcopy" ? /^https?:/u : IS_THERE).test(text)
    );
    return args.slice(copied, to < 0 ? args.length : to).map((arg) => ({ ...arg, isFolder: true }));
  }
  // grep -r key ~/.aws. With -l, it only shows the names.
  const isAboutFolders =
    (/^(?:rg|ag)$/u.test(name) ||
      (/grep$/u.test(name) && says(/^(?:-[a-zA-Z]*[rR]|--(?:dereference-)?recursive$)/u))) &&
    !says(/^(?:-[a-zA-Z]*[clLq]|--(?:count|files-with\S*|quiet)$)/u);
  const unpacks =
    /tar$/u.test(name) &&
    args.some(({ text }, at) => (at === 0 || text.startsWith("-")) && BRINGS_FILES.tar.test(text));
  if (unpacks || (name === "sed" && says(/^(?:-[a-zA-Z]*i|--in-place)/u))) return [];
  if (name === "git" && !says(/^(?:add|commit|stash|diff|show|hash-object)$/u)) return []; // git rm --cached .env
  const first = args.find(({ text }) => !text.startsWith("-"))?.text;
  if (
    /^(?:virtualenv|conda|mamba)$/u.test(name) ||
    ((name === "uv" || runnerOf(name)) && /^(?:venv|virtualenv)$/u.test(first))
  )
    return []; // its folder is called .env
  if (/^(?:env|secrets)$/u.test(first) && says(/^pull$/u)) return []; // vercel env pull .env
  // `cp .env.production .env`, `mv ~/.ssh ~/.ssh.bak`: the name of the copy still tells what it is, so whoever reads it is noticed.
  const [rest, to] = withoutTarget(name, args);
  const target = /^(?:cp|mv)$/u.test(name) ? (to?.text ?? "") : "";
  const folderOf = (path) => path.replace(/[^/]+\/?$/u, "");
  const staysKnown = ({ text }) =>
    IS_SETTINGS_FILE.test(target)
      ? IS_SETTINGS_FILE.test(text)
      : (IS_KEY_FILE.test(target) || IS_KEY_FOLDER.test(target)) &&
        folderOf(text) === folderOf(target);
  const wanted = /grep$|^(?:rg|ag)$/u.test(name)
    ? args.find(({ text }) => !text.startsWith("-"))
    : undefined;
  const looksForOne = LOOKS_FOR_ONE.test(wanted?.text ?? "") && !says(/^-[a-zA-Z]*v/u);
  return rest
    .filter(
      (arg, at) =>
        arg !== wanted &&
        !staysKnown(arg) &&
        !(looksForOne && IS_SETTINGS_FILE.test(arg.text)) &&
        !NAMES_A_KEY.test(arg.text) &&
        ![rest[at - 1]?.text ?? "", arg.text.split("=", 1)[0]].some((option) =>
          TAKES_A_KEY.test(option)
        )
    )
    .map((arg) => (isAboutFolders ? { ...arg, isFolder: true } : arg));
}

/** Without the target of `cp a b ~`, `cp -t ~ a b` and `rsync host:a ~ --delete`, and that target: nothing is read there. And `zip` leaves out what stands behind `-x`. */
function withoutTarget(name, args) {
  if (name === "zip") return [args.slice(0, args.findIndex(({ text }) => text === "-x") >>> 0)];
  if (!/^(?:cp|mv|ln|install|scp|rsync)$/u.test(name)) return [args];
  const isBehind = (at, option) => option.test(args[at - 1]?.text);
  const named =
    name === "rsync"
      ? -1
      : args.findIndex(
          ({ text }, at) =>
            /^--target-directory=/u.test(text) ||
            isBehind(at, /^(?:-[a-zA-Z]*t|--target-directory)$/u)
        ); // for rsync, -t is about the time of the files
  if (named >= 0)
    return [
      args.filter((_, at) => at !== named),
      { text: args[named].text.replace(/^--target-directory=/u, "") }
    ];
  const last = args.findLastIndex(
    ({ text }, at) =>
      !text.startsWith("-") &&
      !(name === "rsync" && isBehind(at, /^(?:-e|--(?:exclude|include|filter|rsh)(?:-from)?)$/u))
  );
  return [args.slice(0, last), args[last]];
}

/** `tar czf - -C ~/.aws credentials`: what follows the folder lies in there. */
function packedBy(args) {
  let folder;
  return args.flatMap((arg, at) => {
    const [, one] = /^(?:-C|--directory=)(.+)$/u.exec(arg.text) ?? [];
    if (one === undefined && !/^(?:-C|--directory)$/u.test(args[at - 1]?.text))
      return folder === undefined ? [arg] : [seenFrom(folder, arg, true)];
    folder = one ?? arg.text;
    return [];
  });
}

/**
 * What a path means after `cd ~/.ssh`: `tar czf - .`, `cat *`, `nc host 80 < x`. curl and the like take one only in `x=@credentials`,
 * `--post-file=credentials` and behind `-T`.
 */
function seenFrom(folder, word, isPath) {
  const [, start, path] =
    /^((?:[\w.-]{1,60}=)?@|--(?:post|upload|body)-file=|if=|)(?:\.\/)?([^\s:@]*)$/u.exec(
      word.text
    ) ?? [];
  if (path === undefined || (!isPath && start === "") || /^(?:[-/~]|\d+\w?$)/u.test(path))
    return word;
  return {
    ...word,
    text: /^\.?$/u.test(path) ? folder : `${start}${folder.replace(/\/$/u, "")}/${path}`
  };
}

/** `env | grep NODE`, `env | sed -n 's/^NODE_//p'`, `env | awk '/^NODE/'`, and `cut -d= -f1` for the names alone. But `grep -v NODE` takes all others. */
function looksForSome({ name = "", args }) {
  const all = args.map(({ text }) => text).join(" ");
  if (all.length > 1000) return false; // nobody looks for that much
  const has = (letters) => new RegExp(`(?:^| )-[a-zA-Z]*[${letters}]`, "u").test(all);
  if (/grep$/u.test(name))
    return has("v")
      ? /key|token|secret|pass|cred|crypt/iu.test(all)
      : has("cq") || /[a-z]{2}/iu.test(all.replace(/(?:^| )-\S*|\[[^\]]*\]/gu, " "));
  if (/^g?sed$/u.test(name)) return /=\.\*/u.test(all) || (has("n") && /\^\\?\(?[A-Z]/u.test(all));
  if (/^[gm]?awk$/u.test(name)) return /(?<!!)\/\^\(?[A-Z]|\$1 ?(?:==|~)|-F ?=.*\$1 ?\}/u.test(all);
  return (
    name === "wc" ||
    (name === "cut" && /(?:^| )-d ?=/u.test(all) && /(?:^| )-f ?1(?: |$)/u.test(all))
  );
}

const ON_THE_SCREEN = /^\/dev\/(?:stdout|stderr|tty)$/u;
/** `sort -u`, but not `sort -o file` */
const ONLY_SORTS = /^(?:LC_ALL=C )?(?:sort|uniq)(?: -[a-np-z]+)*$/iu;
const onlySorts = ({ words: all }) => ONLY_SORTS.test(all.map(({ text }) => text).join(" "));

/**
 * Whether another program, a file or a variable gets what a command shows. `show | curl ...` and `{ env; date; } > x` catch
 * what several commands show, and then it is so for all that stand in a function or a group.
 */
function whatIsCaught(commands, canBeCalled = false) {
  const caught = new Set();
  for (const command of [...commands].reverse()) {
    // env | sort | curl ...
    const { of = command, from, words: all, reads, writes, goesTo, document = {} } = command;
    for (const { by = [] } of [...all, ...reads, document]) for (const one of by) caught.add(one);
    if (goesTo || all[0]?.text === "coproc" || writes.some(({ text }) => !ON_THE_SCREEN.test(text)))
      caught.add(of);
    if (from && (caught.has(of) || !onlySorts(command))) caught.add(from);
  }
  const functions = new Set(
    commands.flatMap(({ then, words: all }) =>
      all[0]?.text === "function" ? [all[1]?.text] : then === "(" ? [all.at(-1)?.text] : []
    )
  );
  const areSeveral = ({ words: all, isBehind }) =>
    !all ||
    (all.length === 0 && isBehind) ||
    (all.length === 1 && /^(?:\}|fi|done|esac)$/u.test(all[0].text)) ||
    all.some(({ text }) => functions.has(text));
  const isAll = [...caught].some(({ words: all }) => all?.at(-1)?.text === "exec");
  const isInsideOne = canBeCalled || [...caught].some(areSeveral);
  return (command) =>
    isAll || (isInsideOne && command.isInside) || caught.has(command.of ?? command);
}

/** `while read -r line; do export "$line"; done < .env`: nothing else gets what is in there. */
function onlyExports(commands) {
  const given = commands.map(({ words: all }) => programOf(all));
  const names = new Set(
    given.flatMap(({ name, args }) => (name === "read" ? args.map(({ text }) => text) : []))
  );
  const usesOne = ({ text }) =>
    [...text.matchAll(/\$\{?([A-Za-z_]\w*)/gu)].some(([, name]) => names.has(name));
  const users = commands.flatMap(({ words: all }, at) =>
    all.some(usesOne) ? [given[at].name ?? ""] : []
  );
  return (
    users.includes("export") && users.every((name) => /^(?:export|\[\[?|test|case|)$/u.test(name))
  );
}

/** `source <(curl ...)`, `bash <(... base64 -d)`. But `source <(kubectl completion bash)` is ordinary. */
const isFetched = ({ by = [] } = {}) =>
  by.some(({ words: all }) => FETCHES.test(programOf(all).name ?? ""));

function lookIntoShell(text, script, depth = 0) {
  const { facts, isMadeAgain, lines } = script;
  if (!isNew(script, "shell", text, depth)) return [];
  if (deletesInSql(text)) facts.deletes_data = true;
  for (const [, given] of text.matchAll(/(?:^|[;&|\n({]|\bthen|\bdo)[ \t]*eval\b([^\n]*)/gu))
    if (!EVAL_OF_A_KNOWN_ONE.test(given)) facts.hides_code = true;
  const more = [];
  const { readings, variables } = readOnce(text, lines);
  if (depth === 0) lines.variables = variables; // `trap 'rm -rf "$x"' EXIT` is a line of its own
  const commands = readings.flat().filter(({ isPattern }) => !isPattern);
  const isIn = (some, command) => some.has(command.of ?? command);
  const filled = new Map(); // find "$x" | xargs rm
  for (const command of commands)
    if (filled.has(command.of)) filled.get(command.of).push(command);
    else if (command.of) filled.set(command.of, [command]);
  const keysFrom = (some) =>
    keysNamedBy(some.map((one) => programOf((filled.get(one)?.[0] ?? one).words)));
  const putIn = new Set(
    commands.flatMap(({ of, words: all, reads, writes, document }) =>
      [...(of?.words ?? all), ...reads, ...writes, document].flatMap((word) => word?.by ?? [])
    )
  );
  // `env | grep NODE` looks for one of them.
  const takenBy = (isProgram) =>
    new Set(
      commands
        .filter(({ from, words: all }) => from && isProgram(programOf(all)))
        .map(({ from }) => from)
    );
  const areFiltered = takenBy(looksForSome);
  for (const command of [...commands].reverse()) {
    // env | sort | grep NODE
    if (isIn(areFiltered, command) && onlySorts(command)) areFiltered.add(command.from);
  }
  const isCaught =
    lines.isCaught || depth > 0 ? () => true : whatIsCaught(readings.flat(), lines.canBeCalled);
  const areSentOn = takenBy(({ name }) => TALKS_TO_OTHERS.has(name) || PACKS.has(name));
  // `export $(grep -v '^#' .env | xargs)` loads the settings, as `source .env` does.
  const loadSettings = new Set(
    commands.flatMap(({ words: all }) => {
      const [first, ...rest] = all.slice(
        all.findIndex(({ text: word }) => !BEFORE_A_COMMAND.has(word))
      );
      return /^(?:export|env)$/u.test(first?.text)
        ? rest.flatMap(({ text: put, by = [] }) => (put === PUT_IN ? by : []))
        : [];
    })
  );
  const loadsLines =
    commands.some(({ reads }) => reads.some(({ text: path }) => IS_SETTINGS_FILE.test(path))) &&
    onlyExports(commands);
  const holdsKeys = ({ text: written, isFolder }, command, name = command.words[0]?.text) => {
    const path = written.replace(SIGNS_IN, "");
    const isLoaded = isIn(loadSettings, command) || (loadsLines && /^(?:done|read)$/u.test(name));
    return (
      (IS_KEY_FILE.test(path) ||
        ((isFolder || COPIES.test(name)) && (IS_KEY_FOLDER.test(path) || isHome(path)))) &&
      !(isLoaded && IS_SETTINGS_FILE.test(path))
    );
  };
  let here; // `cd ~/.ssh`: from there on, relative paths are in this folder, up to the end of `( )` or `$( )`
  const left = []; // by `pushd`
  const goTo = (command, name, args) => {
    const folder =
      args.find(({ text: one }) => one === "-" || !one.startsWith("-"))?.text ??
      (name === "cd" ? homedir() : ""); // `cd -` goes back
    const isPutIn = isIn(putIn, command);
    const isAnotherValue = command.of !== undefined && command.of === here?.from.of; // for x in ~/.ssh dist; do cd $x
    if (name === "pushd") left.push(here);
    if (name === "popd") here = left.pop();
    else if (IS_KEY_FOLDER.test(folder) || isHome(folder))
      here = { folder, from: command, isPutIn };
    else if (
      here &&
      !isAnotherValue &&
      command.level <= here.from.level &&
      here.isPutIn === isPutIn
    )
      here = undefined;
  };
  const hasLeft = (command) => {
    const {
      from: { level, group },
      isPutIn
    } = here;
    return isPutIn === isIn(putIn, command)
      ? command.level < level || (command.level === level && command.group !== group)
      : isPutIn;
  };
  const holdKeys = (
    some,
    command,
    name,
    arePaths = SHOWS.test(name) || COPIES.test(name) || PACKS.has(name)
  ) =>
    some.some(
      (word) =>
        holdsKeys(word, command, name) ||
        (here && holdsKeys(seenFrom(here.folder, word, arePaths || word.isFolder), command, name))
    );
  const look = (command, all = command.words, where = undefined, turn = 0) => {
    const { program, name, args, on: comes = where, isUnseen } = programOf(all);
    if (command.isCut || isUnseen || turn > MAX_NESTED) facts.not_read = true;
    if (turn > MAX_NESTED || (command.then === "(" && all.length === 1)) return; // env() { ... }
    if (!program) {
      if (holdKeys(command.reads, command, name, true)) facts.reads_secrets = true; // $(<~/.ssh/id_rsa)
      return;
    }
    if (/^(?:cd|pushd|popd)$/u.test(name) && turn === 0) goTo(command, name, args);
    // `find . -name "*.pyc" | xargs rm`, `ls *.log | xargs rm`
    const isPiped = lines.shared.left >= 0 && comes?.[0] === WHAT_COMES && command.from?.words;
    const inHere = (some) =>
      here
        ? some.map((word) => (/^\.\/?$/u.test(word.text) ? { ...word, text: here.folder } : word))
        : some; // find .
    const names = (isPiped ? (filled.get(command.from) ?? [command.from]) : [])
      .map(({ words: one }) => programOf(one))
      .flatMap((one) => namesFrom({ ...one, args: inHere(one.args) }));
    const keys = isPiped && names.length === 0 ? keysFrom(comeBefore(command)) : [];
    // find ~/.ssh | cpio -o, tar czf - -T <(find ~/.ssh)
    if (
      TAKES_NAMES.test(name) &&
      [
        comeBefore(command),
        putInto(command),
        ...args.map(({ isFile, by }) => (isFile ? by : []))
      ].some((some) => keysFrom(some).length > 0)
    )
      facts.reads_secrets = true;
    const known = names.length > 0 ? names : keys.length > 0 ? keys : comes;
    if (known && lines.shared.left >= 0) lines.shared.left -= lettersOf(known); // find a b -exec x {} + -exec y {} +
    const on = lines.shared.left < 0 ? undefined : known;
    // `xargs -I{} curl -d @{}`, `find ~/.ssh -exec sh -c 'cat {} | curl ...'`: the same once more for each name.
    if (
      on &&
      on[0] !== WHAT_COMES &&
      args.some(({ text: one }) => one !== "{}" && one.includes("{}"))
    ) {
      const places = args.reduce((sum, { text: one }) => sum + one.split("{}").length, 0);
      for (const { text: path, isFolder, isFilled } of on) {
        const put = isFolder ? `${path}/*` : path;
        lines.shared.left -= lettersOf(args) + places * put.length;
        if (lines.shared.left < 0) break;
        look(
          command,
          [
            program,
            ...args.map((arg) =>
              arg.text.includes("{}")
                ? {
                    ...arg,
                    text: arg.text.replaceAll("{}", () => put),
                    isFilled: arg.isFilled || isFilled
                  }
                : arg
            )
          ],
          undefined,
          turn + 1
        );
      }
    }
    const standsForAll = (arg) => on && (arg === WHAT_COMES || arg.text === "{}");
    const says = (pattern) => args.some((arg) => pattern.test(arg.text));
    const found = name === "find" ? foundBy(inHere(args)) : undefined;
    const removes = /^(?:rm|unlink|shred|srm)$/u.test(name)
      ? [...args.filter((arg) => !arg.text.startsWith("-") && !standsForAll(arg)), ...(on ?? [])]
      : found && says(/^-delete$/u)
        ? found
        : [];
    if (removes.some((target) => target.text !== "" && !isMadeAgain(target.text)))
      facts.deletes_data = true;
    if (
      /^(?:dropdb|wipefs|mkfs(?:\.\w+)?)$/u.test(name) ||
      (name === "git" && says(/^clean$/u) && says(/^-[a-z]*f/u))
    )
      facts.deletes_data = true;
    if (
      (name === "rsync" && says(/^--del(?:ete(?:-.+)?)?$/u)) ||
      (name === "dd" && says(/^of=\/dev\/(?!null$|std)/u)) ||
      (name === "redis-cli" && says(/^flush(?:all|db)$/iu))
    )
      facts.deletes_data = true;
    if (
      /^docker(?:-compose)?$/u.test(name) &&
      (says(/^volume$/u)
        ? says(/^(?:rm|prune)$/u)
        : says(/^(?:down|prune)$/u) && says(/^(?:-v|--volumes)$/u))
    )
      facts.deletes_data = true;
    if (CLOUD.has(name) && says(/^(?:rm|rb|uninstall|destroy|purge|delete(?:-.+)?|terminate-.+)$/u))
      facts.deletes_data = true;

    const addresses = args.filter((arg) => /^https?:\/\//iu.test(arg.text));
    const staysHere =
      addresses.length > 0 &&
      addresses.every((arg) =>
        /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/iu.test(arg.text)
      );
    if (TALKS_TO_OTHERS.has(name) && !staysHere && (name !== "rsync" || says(/^[\w.@${}-]+:/u)))
      facts.uses_network = true;
    if (
      (name === "git" && says(/^push$/u) && !says(/^stash$/u)) ||
      (name === "openssl" && says(/^s_client$/u))
    )
      facts.uses_network = true;
    if (
      [...args, ...command.reads, ...command.writes].some((arg) =>
        /^\/dev\/(?:tcp|udp)\/(?!localhost\/|127\.)/u.test(arg.text)
      )
    )
      facts.uses_network = true;

    // `log "Signing in with $KEY"`: a function gets the name of the file, and what it does with it stands elsewhere.
    const handsOn =
      SHOWS.test(name) || COPIES.test(name) || PACKS.has(name) || TALKS_TO_OTHERS.has(name);
    const times = args.filter(standsForAll).length;
    if (times > 1) lines.shared.left -= times * lettersOf(on); // a thousand names, a thousand times
    const given =
      lines.shared.left < 0 ? args : args.flatMap((arg) => (standsForAll(arg) ? on : [arg]));
    const isSent =
      here && TALKS_TO_OTHERS.has(name)
        ? args
            .filter((_, at) => /^(?:-T|--upload-file)$/u.test(args[at - 1]?.text))
            .map((arg) => ({ ...arg, isFolder: true }))
        : [];
    const isRead = USES_KEYS.has(name)
      ? []
      : [...readBy(name, given).filter(({ isFilled }) => !isFilled || handsOn), ...isSent];
    if (
      holdKeys(isRead, command, name) ||
      (!USES_KEYS.has(name) && holdKeys(command.reads, command, name, true))
    )
      facts.reads_secrets = true;
    // On the screen, only whoever started the script sees them. That is the same as `env` without a script.
    const showsAll =
      /^(?:env|printenv)$/u.test(name) &&
      args.every(({ text: arg }) => /^(?:-0|--null)$/u.test(arg));
    if (showsAll && !isIn(areFiltered, command)) {
      if (turn > 0 || isCaught(command)) facts.reads_secrets = true;
      else lines.shared.showsAll = true;
    }
    if ((name === "export" && says(/^-p$/u)) || (name === "security" && says(/^(?:find|dump)-/u)))
      facts.reads_secrets = true;
    // `set | curl ...`, `declare -x | base64`. But `set | sed -n 's/^NODE=//p'` looks for one of them.
    const isAboutAll =
      name === "set"
        ? args.length === 0
        : /^(?:declare|typeset)$/u.test(name) &&
          args.length > 0 &&
          args.every((arg) => /^-[a-zA-Z]*[xp]/u.test(arg.text));
    if (isAboutAll && isIn(areSentOn, command)) facts.reads_secrets = true;

    if (/^(?:source|\.)$/u.test(name) && isFetched(args[0])) facts.hides_code = true;
    if (/^(?:pwsh|powershell)$/u.test(name) && says(/^-e(?:c|nc\w*)?$/iu)) facts.hides_code = true;

    if (name === "find") for (const part of runByFind(args)) look(command, part, found, turn + 1);
    const runner = runnerOf(name);
    for (const { line, code, word, module, isWaiting } of runner
      ? whatRuns(runner, { ...command, name, args })
      : []) {
      if (line === undefined && code === undefined) {
        // `curl ... | sh`, `base64 -d x | sh`, `cat | sh`, `bash <(curl ...)`
        if (word ? isFetched(word) : !module && (!isWaiting || command.from))
          facts.hides_code = true;
      } else if (/^\s*(?:\$(?:\w+|\{\w+\})\s*)?$/u.test(line ?? code))
        facts.hides_code = true; // sh -c "$(...)", sh -c "$x"
      else if (depth >= MAX_NESTED) facts.not_read = true;
      else if (line !== undefined) more.push(...lookIntoShell(line, script, depth + 1));
      else more.push(...lookIntoCode(code, runner.kind, script, depth + 1));
    }

    // ssh host 'rm -rf /data', trap 'rm -rf "$x"' EXIT
    const isThere = startsThere({ name, args });
    if (!PASS_ON.has(name) && !isThere) return;
    for (const arg of args.filter(({ text: given }) => /\s/u.test(given))) {
      if (depth >= MAX_NESTED) facts.not_read = true;
      else more.push(...lookIntoShell(arg.text, script, depth + 1));
    }
    const at = programAt(
      args,
      ({ text: given }) => DOES_SOMETHING.test(nameOf(given)) || runnerOf(nameOf(given)),
      isThere
    );
    if (at >= 0) look(command, args.slice(at), undefined, turn + 1);
  };
  for (const command of commands) {
    if (here && hasLeft(command)) here = undefined;
    look(command);
  }
  return depth > 0 ? more : [...more, ...startedInside(text, script)];
}

/** What a script starts is read as well, where its path is written there. */
function startedInside(text, { folders, facts, lines }) {
  const { scripts, isTooMuch } = startedBy(text, folders, { isStrict: false, lines });
  if (isTooMuch) facts.not_read = true;
  if (scripts.some(({ isChanged, isMaybe }) => isChanged && !isMaybe)) facts.hides_code = true; // `curl -o x.sh ...; sh x.sh`
  return scripts.filter(({ paths, isUnseen }) => paths && !isUnseen);
}

/** path.join(__dirname, 'dist') */
const JOINS_A_PATH = "(?:os\\.path|path)\\.(?:join|resolve)\\(([^()\\n]*)\\)";
/** They delete the path that they are given. In R, rm(list = ls()) is about variables. */
const DELETES_A_PATH =
  "(?:(?:(?<![\\w.$])([\\w.$]{1,80})\\.)?\\b(?:rmtree|rimraf(?:\\.sync)?|removedirs|rm(?!\\(list\\b)|rmSync|rmdirSync|unlinkSync|unlink|removeSync|emptyDirSync|remove_dir_all" +
  "|(?<=::)remove_file|rm_rf|rm_r|rm_f|(?<=\\bos\\.)(?:remove(?:\\.all)?|Remove(?:All)?)|(?<=\\b[Ff]ile\\.)(?:delete|Delete|remove)|(?<=\\bFiles\\.)delete\\w*|(?<=\\bDirectory\\.)Delete" +
  "|(?<=\\bFileUtils\\.)(?:remove|delete|forceDelete|cleanDirectory)\\w*|(?:(?<=\\bfs\\.)|(?<=\\bfse\\.)|(?<=\\bfsExtra\\.))(?:remove|emptyDir)|(?<=\\bDeno\\.)remove(?:Sync)?" +
  "|(?:(?<=\\bsyscall\\.)|(?<=\\bunix\\.))Unlink)!?\\s*\\(|(?<![\\w.$:])rm_rf\\s{1,9}(?=[\"'\\w@]))" +
  // Its first argument, where it is no option: rm('-rf', 'dist')
  "\\s*(?:[\"']-\\w{1,9}[\"']\\s*,\\s*)?((?:[^(),\\n\"'`]|\"[^\"\\n]*\"|'[^'\\n]*'|`[^`\\n]*`|\\((?:[^()\\n]|\\((?:[^()\\n]|\\([^()\\n]*\\))*\\))*\\)){0,300})";
const DELETES_FILES =
  "\\bunlink\\s+(?:[\"'$@<]|(?:glob|qw|for|foreach)\\b)|\\bremove_tree\\b|\\bFileUtils\\.(?:rm|remove)\\w*\\s+[\"'\\w@$:%*[]|\\bFile\\.(?:delete|unlink)\\s+[\"'\\w]|\\bRemove-Item\\b" +
  // map(os.remove, files), from os import remove, from shutil import rmtree as gone
  "|(?<=[(,]\\s{0,9})(?:os\\.(?:remove|unlink)|shutil\\.rmtree|fs\\.(?:unlink|rm)(?:Sync)?)\\s{0,9}(?:,\\s{0,9}([\\w.$]*)|\\))" +
  "|\\bfrom\\s+os\\s+import\\s[^\\n#]{0,200}\\b(?:remove|unlink|removedirs)\\b|\\bfrom\\s+shutil\\s+import\\s[^\\n#]{0,200}\\brmtree\\s+as\\b" +
  // Kotlin, Groovy, Dart, Java, C#, PowerShell, Swift, PHP, Ruby
  "|\\b(?:deleteRecursively|deleteDir|deleteSync)\\(|\\.delete\\(\\s{0,9}recursive:\\s{0,9}true|\\.Delete\\(\\s{0,9}(?:recursive:\\s{0,9})?true\\s{0,9}\\)|\\bFiles?::delete\\b|\\]::Delete\\(" +
  "|\\b(?:rm|ri|del|erase|rd|rmdir)\\s[^\\n;|]{0,200}(?<!-)-(?:[Rr]ecurse|[Ff]orce)\\b|\\bremoveItem\\(at(?:Path)?:|\\barray_map\\(\\s{0,9}[\"']unlink\\b" +
  "|\\bDir\\.(?:delete|rmdir|unlink)\\b|\\.rmtree(?=\\s{0,9}(?:[;\\n]|$)|\\s{1,9}(?:if|unless)\\b)";
/** Many rows, a table, a database or a machine at once. */
const DELETES_DATA =
  "\\bdrop_all\\(|\\bdrop(?:_d|D)atabase\\(|\\bdrop_table[\\s(]\\s{0,9}[:\"']|\\bop\\.drop_(?:table|column)\\(|\\.drop\\(\\s{0,9}\\)|\\.(?:delete_all|destroy_all)\\b" +
  // Order.objects.all().delete(), knex('orders').del(), Order.destroy({ where: {} })
  "|\\)\\s{0,99}\\.delete\\(\\s*(?:synchronize_session\\s*=\\s*[\"'\\w]+\\s*)?\\)" +
  "|\\b(?:knex|db|trx)\\([\"'`][^\"'`\\n]{1,100}[\"'`]\\)\\s{0,99}\\.(?:del|truncate)\\(\\s{0,9}\\)" +
  "|\\.destroy\\(\\s{0,9}\\{\\s{0,9}(?:where:\\s{0,9}\\{\\s{0,9}\\}|truncate:\\s{0,9}true)" +
  "|\\bdelete(?:_m|M)any\\(\\s*(?:\\{\\s*\\}\\s*)?[,)]|\\bDeleteMany\\(\\s{0,9}[^,()\\n]{1,60}(?:\\(\\))?,\\s{0,9}bson\\.[MD]\\{\\s{0,9}\\}|\\.(?:flush(?:all|d[bB]|D[bB])|Flush(?:All|DB))\\(" +
  "|\\bSchema::drop\\w*\\(|\\bDB::table\\([^()\\n]{0,200}\\)\\s{0,99}->(?:delete|truncate)\\(\\s{0,9}\\)|::truncate\\(\\s{0,9}\\)" +
  "|\\.(?:delete_(?:bucket|table|db_instance|db_cluster)|terminate_instances)\\(";
const DELETES = new RegExp(`${DELETES_A_PATH}|${DELETES_FILES}|${DELETES_DATA}`, "gu");
const TALKS = new RegExp(
  "\\b(?:requests|httpx)\\.(?:get|post|put|patch|delete|head|request|stream|Session|Client|AsyncClient)\\(|\\baiohttp\\b|\\burllib\\.request\\b|\\burllib[23]\\b|\\burlopen\\(|\\bhttp\\.client\\b" +
    "|\\bsocket\\.\\w+\\(|\\b(?:smtplib|ftplib|paramiko)\\b|\\b(?:boto3|telnetlib)\\.\\w|\\b(?:from|import)\\s+google\\.cloud\\b|\\basyncio\\.open_connection\\(|\\bwebsockets\\.(?:connect|serve)\\(" +
    "|\\bfrom\\s+(?:requests|httpx|boto3|websockets)\\s+import\\b|\\bimport\\s+(?:requests|httpx|boto3)\\s+as\\b" +
    // JavaScript
    "|(?<!\\bENV\\.)\\bfetch\\(|\\baxios\\b|\\bXMLHttpRequest\\b|\\bnew WebSocket\\(|\\bhttps?\\.(?:request|get)\\(|\\bnet\\.(?:connect|createConnection)\\(" +
    "|\\b(?:require\\(|from|import\\(?)\\s{0,9}[\"'](?:got|undici|superagent|nodemailer|@aws-sdk/[^\"'\\n]{1,80}|@google-cloud/[^\"'\\n]{1,80})[\"']|\\brequire\\([\"'](?:node:)?https?[\"']\\)\\.(?:request|get)\\(" +
    "|\\{[^{}]{0,200}\\b(?:request|get)\\b[^{}]{0,200}\\}\\s{0,9}(?:=\\s{0,9}require\\(|from)\\s{0,9}[\"'](?:node:)?https?[\"']" +
    // Go, Java, Kotlin, Swift, C# and PowerShell, Rust, Dart
    "|\\bhttp\\.(?:(?:Get|Post|PostForm|NewRequest\\w*)\\(|Client\\{|DefaultClient\\b)|\\bnet\\.Dial\\w*\\(|\\bHttps?(?:Client|URLConnection)\\b|\\bopenStream\\(|\\.openConnection\\(" +
    '|\\bnew\\s+(?:java\\.net\\.)?Socket\\((?!"(?:localhost|127\\.))|\\bSocket\\("(?!localhost|127\\.)' +
    "|\\bURL\\([\"']https?:[^\"'\\n]{0,300}[\"']\\)\\.read(?:Text|Bytes)\\(|\\bURLSession\\b" +
    "|\\bnew\\s+(?:[\\w.]{1,60}\\.)?(?:Web|Tcp)Client\\(|\\b(?:Net|Sockets)\\.(?:Web|Tcp)Client\\b|\\bWebClient\\.(?:create|builder)\\(" +
    "|\\bInvoke-(?:WebRequest|RestMethod)\\b|\\b(?:iwr|irm)\\s{1,9}(?:-|[\"']?https?:|\\$)" +
    "|\\breqwest::|\\bureq::|\\bTcpStream::connect\\(|\\bpackage:http/" +
    // Perl, Ruby, PHP, Julia, Elixir, R
    "|\\bNet::HTTP\\b|\\bIO::Socket\\b|\\bLWP::|\\bHTTP::Tiny\\b|\\bURI\\.open\\(" +
    "|\\b(?:HTTParty|Faraday|TCPSocket|RestClient)\\.(?:new|open|get|post|put|patch|delete|head)\\b|\\binclude\\s+HTTParty\\b|\\bRestClient::Re" +
    "|\\bcurl_exec\\(|\\b(?:fsockopen|stream_socket_client)\\(|\\bGuzzle" +
    "|\\b(?:file_get_contents|fopen)\\(\\s{0,9}[\"']https?:|\\bHTTP\\.(?:get|post|put)\\(|\\bDownloads\\.download\\(|\\bHTTPoison\\b|:httpc\\.request\\(|\\bReq\\.(?:new|get|post|put|request)!?\\(" +
    "|\\bdownload\\.file\\(|\\bhttr2?::|\\blibrary\\(httr2?\\)",
  "u"
);
/** All variables at once. One that is named, such as the key for the service a script works with, is ordinary. */
const READS_ALL_VARIABLES = new RegExp(
  "\\b(?:str|dumps|print|stringify|entries|log|urlencode)\\(\\s*(?:dict\\(\\s*)?(?:os\\.environ|process\\.env)\\s*(?:,|\\)(?!\\s{0,99}\\.filter\\())" +
    "|\\b(?:json|data|body|params)\\s*[=:]\\s*(?:dict\\(\\s*)?(?:os\\.environ|process\\.env)\\b(?![.[])|\\bos\\.environ\\.items\\((?!\\)\\s{0,9}(?::\\s{0,99})?if\\s{1,9}\\w{1,60}(?:\\.startswith\\(|\\s(?:in|==)\\s))" +
    "|\\bENV\\.(?:to_h|each(?:_pair)?)\\b|(?:\\bfor(?:each)?|\\()\\s{0,9}(?:sort\\s{1,9})?keys\\s{0,3}\\(?\\s{0,3}%ENV\\b" +
    "|\\b(?:[FS]?[Pp]rint(?:ln|f)?|Join|Marshal\\w*)\\([^()\\n]{0,60}os\\.Environ\\(\\)|\\bSystem\\.getenv\\(\\)(?!\\.(?:get|containsKey))|\\bGetEnvironmentVariables\\(\\)" +
    "|\\benv::vars\\(\\)(?!\\s{0,99}\\.(?:filter|find|any)\\b)|\\b(?:print_r|var_dump|json_encode|serialize)\\(\\s{0,9}(?:\\$_ENV\\s{0,9}[,)]|getenv\\(\\s{0,9}\\))",
  "u"
);
const READS_KEY_FILES = new RegExp(
  `["'\`/](?:[^"'\`\\n]{0,200})(?:${KEY_FILES})` +
    "|(?:homedir\\(\\)|\\bhome\\(\\)|\\bDir\\.home\\b|\\bHOME\\b)[^\\n]{0,60}\\.npmrc\\b" +
    "|\\b(?:open|Path|read(?!_env|_dotenv)\\w*|createReadStream)\\(\\s*[\"'`](?:[^\"'`\\n]{0,200}/)?\\.env(?:\\.(?:local|prod\\w*|staging))?[\"'`]",
  "u"
);
/** '.ssh', "~/.aws". But (home / ".ssh").mkdir() reads no key, and neither does .glob("*.pub"). */
const NAMES_A_KEY_FOLDER =
  /["'`](?:[^"'`\n]{0,200}\/)?\.(?:ssh|aws|gnupg|kube)\/?["'`](?!\)?\.(?:(?:mkdir|exists|is_dir|chmod)\(|r?glob\(["']\*\.pub["']))/u;
/** os.makedirs(os.path.expanduser("~/.ssh")), fs.existsSync(path.join(os.homedir(), '.aws')), and ['.git', '.ssh', '.aws'], which a program leaves out */
const ONLY_NAMES_FOLDERS = new RegExp(
  "\\b(?:makedirs|mkdir\\w*|MkdirAll|ensureDir(?:Sync)?|create_dir(?:_all)?|createDirector(?:y|ies)|CreateDirectory|exists(?:Sync)?|isdir|is_dir|isDirectory|Stat)(?:\\s{1,3}[\\w.]{1,60})?" +
    "\\((?:[^()\\n]|\\((?:[^()\\n]|\\([^()\\n]{0,200}\\)){0,200}\\)){0,200}\\)|(?:[\"'`]\\.[\\w.-]{1,40}[\"'`]\\s{0,9},\\s{0,99}){1,50}[\"'`]\\.[\\w.-]{1,40}[\"'`]",
  "gu"
);
/** os.listdir(x), fs.readFileSync(x), Dir[x], open my $h, "<", $x */
const GOES_THROUGH_FILES = new RegExp(
  "(?:listdir|list_?files|scandir|iterdir|walk|glob|chdir|copy|\\bcp|(?<!th)(?<!sp)read|(?<!url)(?<!url_)open|getfiles|enumeratefiles|contents|make_archive|fromdirectory|children|entries)\\w{0,30}!?\\s?\\(" +
    "|\\bDir\\[|\\b(?:open|opendir|glob)\\s{1,3}(?:my\\b|[\"'$@(])|\\bFile\\.(?:read|open|ls)\\b|\\b(?:Get-ChildItem|Get-Content|Copy-Item|Compress-Archive)\\b",
  "iu"
);
const goesThroughKeys = (code) =>
  NAMES_A_KEY_FOLDER.test(code) &&
  GOES_THROUGH_FILES.test(code) &&
  NAMES_A_KEY_FOLDER.test(code.replace(ONLY_NAMES_FOLDERS, ""));
/** connect(host, key_filename="~/.ssh/id_rsa"), { privateKeyPath: '...' }: the key that a program signs in with. A variable is written `key_filename = `. */
const SIGNS_IN_WITH =
  /\b(?:key_filename|ssh_pkey|client_keys|key_file|privateKeyPath|identityFile)(?:=|["']?\s?:\s?)[^,\n]{0,200}/gu;
const DECODES = new RegExp(
  "\\bb(?:64|32|85)decode\\(|\\bfromhex\\(|\\batob\\(|\\bunhexlify\\(|[\"']base64[\"']\\s*\\)|\\bbase64_?decode\\(|\\bdecode64\\(|\\bfromCharCode\\(|\\bFromBase64String\\(" +
    "|\\bmarshal\\.loads\\(|\\bEncoding\\.DecodeString\\(|\\bgetDecoder\\(\\)|\\bdecode_base64\\(",
  "u"
);
const RUNS_COMMANDS = new RegExp(
  "\\bos\\.(?:system|popen|exec\\w*|spawn\\w*)\\b|\\bsubprocess\\b|\\bchild_process\\b|\\bsystem2?\\(|\\bshell_exec\\(|\\bInvoke-Expression\\b" +
    "|\\bexec\\.Command|\\bProcessBuilder\\(|\\bgetRuntime\\(\\)|\\bProcess(?:\\.(?:Start|run)|StartInfo\\b|\\(\\))|\\bCommand::new\\(|\\b(?:System|os)\\.(?:cmd|shell)\\(|[\"']\\.execute\\(" +
    "|(?<![\\w.>])(?:exec|passthru|proc_open)\\(\\s{0,9}\\$|\\bOpen3\\.\\w|\\bopen3\\(|\\bsys\\.process\\b|\\b[iI][oO]\\.popen\\b",
  "u"
);
/** In a compiled language it is some function that somebody has given this name. */
const EVALUATES = /(?<![\w.$])eval\s*\(/u;
/** Perl and Ruby: eval $code, eval decode_base64("..."). But eval { ... } catches errors, and eval "use X; 1" can be read. */
const EVALUATES_A_VALUE =
  /(?<![\w.$])eval\s{1,9}(?:\$\w|"\$\w{1,60}"|[A-Za-z_][\w.:]{0,80}\()|^[ \t]*(?:\w{1,60}\s{0,9}=\s{0,9})?eval[ \t]{1,9}[a-z_]\w{0,60}[ \t]*(?:[,;]|$)/mu;
const HIDES = new RegExp(
  "\\bnew Function\\s*\\(|\\b__import__\\s*\\(|\\bgetattr\\(\\s*(?:os|shutil|subprocess|builtins|__builtins__|importlib)\\b|\\b(?:os|shutil|subprocess|builtins)\\.__dict__" +
    "|\\bimport_module\\((?!\\s*[fF]?[\"'][\\w.]+(?:\\.\\{\\w+\\})?[\"']\\s*[,)])|\\bInvoke-Expression\\b|\\biex\\s|\\b(?:powershell|pwsh)(?:\\.exe)?\\s(?:[^\\n;|]{0,200}\\s)?-[eE](?:[cC]|[nN][cC]\\w{0,20})?\\s" +
    "|\\bCode\\.eval_\\w+\\(|\\bGroovyShell\\(|\\bScriptEngineManager\\b|(?<![\\w.])create_function\\(\\s{0,9}[\"'$]|\\bloadstring\\(" +
    "|\\(0,\\s?eval\\)\\s?\\(|\\bvm\\.runIn\\w{1,20}\\(|\\brunIn(?:This|New)Context\\(|\\bimport\\(\\s{0,9}[\"'`]data:",
  "u"
);
const HIDES_IN_PYTHON = /(?<![\w.])exec\s*\(/u;

const A_STRING =
  "(?:\"\"\"[\\s\\S]{1,2000}?\"\"\"|'''[\\s\\S]{1,2000}?'''|\"(?:[^\"\\\\\\n]|\\\\.){0,4000}\"|'(?:[^'\\\\\\n]|\\\\.){0,4000}'|`[^`]{0,4000}`|\\[\\[[^\\]]{0,4000}\\]\\])";
const JOINED = `((?:\\s{0,9}${PLUS}\\s{0,9}(?:${A_STRING}|[\\w.$]{1,80}(?:\\([^()\\n]{0,200}\\))?|\\([^()\\n]{0,200}\\))){0,30})`;
/** What stands in c( ) is a list in R. */
const MORE_WORDS = `((?:\\s{0,9},\\s{0,9}(?:${A_STRING}|(?!(?:args\\s{0,3}=\\s{0,3})?c\\()[\\w.$]{1,80})){0,30})`;
/** os.system("rm -rf x"), execSync(`...`), spawn("rm", ["-rf", "x"]), and in Perl and Ruby system "rm", "-rf", "x". */
const COMMAND_IN_A_STRING = new RegExp(
  "(?<![\"'`])\\b(?:(?:system2?|exec|do shell script|os\\.execute|io\\.popen)\\s{0,3}\\(?|(?<![./$-])sh(?:\\s{1,3}|\\()" +
    "|(?:popen(?:2e?|3)?|Popen|execSync|execFile|execFileSync|execa|execaSync" +
    "|execaCommand|spawn|spawnSync|shell_exec|passthru|proc_open|run|runSync|call|check_call|check_output|getoutput|getstatusoutput|capture(?:2e?|3)|create_subprocess_\\w{4,5}|(?:System|os)\\.(?:cmd|shell)|os\\.proc" +
    "|ProcessBuilder|Process(?:\\.[Ss]tart|StartInfo)?|exec\\.Command)\\(|exec\\.CommandContext\\(\\w{1,60}(?:\\.\\w{1,60}\\(\\))?,|open\\s{0,3}\\(?[^,()\\n]{1,60},\\s{0,9}[\"'](?:\\|-|-\\|)[\"'],)" +
    `\\s{0,99}[fFrRbBsS$@]{0,2}(${A_STRING})${JOINED}${MORE_WORDS}(?:\\s{0,99},\\s{0,99}(?:\\[([^\\]]{0,4000})\\]|(?:args\\s{0,3}=\\s{0,3})?c\\(((?:[^()]|\\([^()]{0,400}\\)){0,4000})\\)))?`,
  "gu"
);
/** subprocess.run(["rm", "-rf", "x"]), run(["rm"] + files), os.execvp("rm", ["rm", "-rf", "x"]) */
const COMMAND_IN_A_LIST = new RegExp(
  "\\b(?:(?:run|runSync|call|check_call|check_output|popen|Popen|spawn|capture2e?|capture3)\\(|exec[lv]\\w{0,3}\\([^,()\\n]{1,300},)\\s{0,99}" +
    "(?:\\[([^\\]]{1,4000})\\](\\s{0,9}\\+)?|\\[(?=\\s{0,99}[\"'])([^\\]]{4000})|(?<=,\\s{0,99})([^()[\\]]{1,4000})\\))" +
    // Java and Kotlin: exec(new String[]{"rm", "x"}), new ProcessBuilder(List.of("rm", "x")). Groovy: ["rm", "x"].execute(). Scala: Seq("rm", "x").!
    "|\\b(?:exec|ProcessBuilder)\\(\\s{0,9}(?:new String\\[\\]\\s{0,9}\\{|(?:arrayOf|listOf|List\\.of|Arrays\\.asList)\\()([^(){}]{1,4000})[)}]" +
    "|\\[([^[\\]]{1,4000})\\]\\s{0,9}\\.execute\\(|\\bSeq\\(([^()]{1,4000})\\)\\s{0,9}\\.\\s{0,9}!",
  "gu"
);
/** zx, Bun and execa: $`rm -rf x`, execa`rm -rf x` */
const COMMAND_IN_A_TEMPLATE =
  /(?<![\w$])(?:\$|execa(?:Sync)?)(?:\(\{[^{}]{0,200}\}\))?`([^`]{1,4000})`/gu;
/**
 * Perl, Ruby, PHP and Julia: `rm -rf x`, qx(rm -rf x), %x{rm -rf x}. In printf("%x/%x"), it is a number, and in the text "Run `rm x`"
 * a remark, so texts are passed over. But in Ruby, "size: #{`du x`}" runs it.
 */
const COMMAND_IN_BACKQUOTES = new RegExp(
  "(?<!\\\\)(?:\"(?:[^\"\\\\\\n`]|\\\\.|(?<!#\\{)`){0,4000}\"|'(?:[^'\\\\\\n]|\\\\.){0,4000}')" +
    "|`([^`\\n]{1,4000})`|(?:\\bqx|%x)\\s?(?:\\(((?:[^()\\n]|\\([^()\\n]{0,400}\\)){1,4000})\\)|\\{((?:[^{}\\n]|\\{[^{}\\n]{0,400}\\}){1,4000})\\}|\\[([^[\\]\\n]{1,4000})\\])" +
    "|\\bqx\\s?(?:/([^/\\n]{1,4000})/|\\|([^|\\n]{1,4000})\\||!([^!\\n]{1,4000})!)",
  "gu"
);
/** In Rust, Swift and C#, the program and its arguments stand apart: Command::new("rm").arg("-rf").args(files) */
const PROGRAMS_AND_ARGUMENTS = [
  /\bCommand::new\(\s{0,9}"([^"\n]{1,300})"\s{0,9}\)((?:\s{0,99}\.args?\((?:[^()]|\([^()]{0,400}\)){0,400}\)){0,30})/gu,
  /\b(?:executableURL|launchPath)\s{0,9}=[^"\n]{0,60}"([^"\n]{1,300})"[^}]{0,400}?\barguments\s{0,9}=\s{0,9}\[([^\]]{0,4000})\]/gu,
  /\bFileName\s{0,9}=\s{0,9}"([^"\n]{1,300})"[^}]{0,400}?\bArguments\s{0,9}=\s{0,9}[$@]{0,2}("(?:[^"\\\n]|\\.){0,4000}")/gu
];
/** "rm " $1 " x" in awk */
const A_CHAIN =
  '(?<!\\\\)("(?:[^"\\\\\\n]|\\\\.){0,4000}"(?:[ \\t]{0,9}"(?:[^"\\\\\\n]|\\\\.){0,4000}"|(?:[ \\t]{1,9}|(?=\\$))\\$?\\w{1,60}(?!\\w)){0,30})';
/** awk: system("rm " $1), print "rm " $1 | "sh", "rm x" | getline. Scala: "rm x".! */
const COMMAND_IN_A_CHAIN = new RegExp(
  `\\bsystem\\(\\s{0,9}${A_CHAIN}|${A_CHAIN}\\s{0,9}(?:\\|\\s{0,9}(?:"(?:/bin/)?(?:ba)?sh"|getline\\b)|\\.\\s{0,9}!(?!=))`,
  "gu"
);
/** exec(open("x.py").read()), runpy.run_path("x.py") */
const RUNS_ANOTHER_FILE =
  /\b(?:exec(?:file)?|run_path)\(\s*(?:compile\(\s*)?(?:(?:open|(?:pathlib\.)?Path)\(\s*)?["']([^"'\n]{1,300})["']/gu;

/** \! rm -rf x, and \i x.sql, which runs another file */
const COMMAND_IN_SQL =
  /^[ \t]*(?:(?:\\!|\.(?:shell|system)\b)[ \t]*(\S.*)|(?:\\ir?|\\\.|\.read)[ \t]+["']?([^\s"';]+)|source[ \t]+["']?([^\s"';]+\.sql)\b)/gmu;
/** COPY orders TO PROGRAM 'gzip > orders.gz' */
const PROGRAM_IN_SQL = /\b(?:TO|FROM)\s+PROGRAM\s+'((?:[^'\n]|''){1,4000})'/giu;

/** cmd = "rm -rf /data", which is run later, and cmd = "rm -rf " + folder */
const DELETES_IN_A_STRING =
  /["'`]((?:sudo\s+)?rm\s+-(?=[a-zA-Z]*[rRf])[a-zA-Z]+\s+[^"'`\n]{0,300})(?:["'`]\s{0,9}(?:[+&]|\.\.?|<>)\s{0,9}(?:[\w.]{1,60}\()?\$?(\w{1,60}))?/gu;

/** cmd = ["rm", "-rf", folder], which is run later. Where no folder stands there, one is added later. But spawn("docker", ["rm", "-f", x]) is about a container. */
const DELETES_IN_A_LIST =
  /((?<![\w-])(?:docker|podman|nerdctl|git)["'`]?\s{0,9}(?:[(,]|\)\s{0,99}\.args\(&?)\s{0,9})?\[\s{0,99}((?:["']sudo["']\s{0,9},\s{0,99})?["']rm["']\s{0,9},\s{0,99}["']-(?=[a-zA-Z]{0,9}[rRf])[a-zA-Z]{1,9}["'])(\s{0,9},\s{0,99}[^\s\]][^\]]{0,1000})?/gu;

/** 'a', """a""" and [[a]] without their quotes */
function plain(string) {
  const size = /^(?:"""|''')/u.test(string) ? 3 : string.startsWith("[[") ? 2 : 1;
  return string.slice(size, -size).replace(/\\(["'`])/gu, "$1");
}

const upTo = (depth) => `(?:[^()\\n]${depth > 0 ? `|\\(${upTo(depth - 1)}\\)` : ""}){0,200}`;
/** os.path.join(os.path.dirname(__file__), "x.sh"), str(Path(__file__).parent / "x.sh"), join(__dirname, 'x.sh'), HERE / "x.sh", and the same in {} in a text */
const A_PATH_IN_CODE = new RegExp(
  "(\\$?\\{)?(?<![\\w$.])((?:(?:(?:(?:os\\.)?path\\.)?(?:join|resolve|dirname|abspath|realpath|normpath)|(?:pathlib\\.)?Path|fileURLToPath|os\\.fspath|str)" +
    `\\(${upTo(3)}\\)|[A-Za-z_]\\w{0,60}(?=(?:\\.parent){0,5}\\s{1,9}/\\s{1,9}(?:"[^"\\n]{0,200}"|\'[^\'\\n]{0,200}\')))(?:\\.(?:parent\\b|parents\\[\\d\\]|pathname\\b|(?:resolve|absolute|as_posix|joinpath|with_name)\\(${upTo(1)}\\))` +
    "|\\s{0,9}/\\s{0,9}(?:\"[^\"\\n]{0,200}\"|'[^'\\n]{0,200}'|[\\w.]{1,60}(?!\\()))*)(\\})?",
  "gu"
);
const IS_JOINED = new RegExp(`^${JOINS_A_PATH}$`, "u");
const FOLDER_IN_A_TEXT = /\$\{(?:__dirname|import\.meta\.dirname)\}|(?<!\$)\{os\.getcwd\(\)\}/gu;
/** Every text in Python, so that the end of one is not taken for the start of another: "-rf", "x". Of f"{folder}/x.sh", the letter comes first. */
const TEXTS_IN_PYTHON =
  /(?:(?<!\w)([rRbBuUfF]{1,2}))?("""[\s\S]{0,4000}?"""|'''[\s\S]{0,4000}?'''|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)/gu;
const HOLDS_A_NAME = /^(["'])(?!\1)[^`\\\n]*(?<!\{)\{\w{1,60}\}(?!\})[^`\\\n]*\1$/u;
/** The same code, but the paths and texts that are put together in it are all written in one way: path.join("$PWD/x.sh") and `${folder}/x.sh`. */
function inOneWay(code, kind) {
  if (kind !== "python" && kind !== "node") return code;
  const text = withPlainPaths(code)
    .replace(FOLDER_IN_A_TEXT, () => "${PWD}")
    .replace(A_PATH_IN_CODE, (all, opens = "", given, closes = "") => {
      const isInText = opens !== "" && closes !== "";
      if (!isInText && IS_JOINED.test(given)) return all;
      const path = pathWritten(given.replace(/\.with_name\(/gu, ".parent / ("));
      if (path === undefined || /["'`\\\s]/u.test(path)) return all;
      return isInText
        ? path.replace(/\$(\w+)/gu, "${$1}")
        : `${opens}path.join("${path}")${closes}`;
    });
  return kind === "node"
    ? text
    : text.replace(TEXTS_IN_PYTHON, (all, letters, given) => {
        if (!/f/iu.test(letters ?? "") || !HOLDS_A_NAME.test(given)) return all;
        return `\`${given
          .slice(1, -1)
          .replace(/(?<![{$])\{(\w{1,60})\}(?!\})/gu, "${$1}")
          .replace(/\{\{|\}\}/gu, ([mark]) => mark)}\``;
      });
}

/** path.join(__dirname, 'dist') is dist. */
function pathOf(joined) {
  const parts = [...joined.matchAll(/["'`]([^"'`]*)["'`]/gu)].map(([, part]) => part);
  return parts.length === 0 || parts.some((part) => part.startsWith("/")) ? "$_" : parts.join("/");
}

/** "a", 'a', `a`, a path that is put together, or a name. The names in quote(a) and f"a" are left out. */
const AN_ITEM = new RegExp(
  `(${PLUS}\\s{0,9})?(?:"((?:[^"\\\\\\n]|\\\\.)*)"|'((?:[^'\\\\\\n]|\\\\.)*)'|\`([^\`]*)\`|${JOINS_A_PATH}|(?<![\\w$])(?<![\\w$]\\.)([\\w.$]{1,200})(?![\\w.$"'\`]|\\((?!\\))))`,
  "yu"
);
const BEGINS_AN_ITEM = /["'`\w.$+<&]/gu;
const IS_NOT_CLOSED = /"(?:[^"\\\n]|\\.)*|'(?:[^'\\\n]|\\.)*|`[^`]*/uy;
const STANDS_FOR = new Map([
  ["sys.executable", "python3"],
  ["process.execPath", "node"]
]);
/** `${folder}/x.sh` */
const HOLDS_ONLY_NAMES = /^[^"`\\$]*(?:\$\{\w+\}[^"`\\$]*)+$/u;
/**
 * All items of a text, one after the other. Where a quote is not closed, the others like it that stand before that place are
 * not either. So nobody has to look from each of them to the end again.
 */
function* itemsIn(text) {
  const from = (pattern, at) => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };
  const notClosedUntil = new Map();
  for (let begin = from(BEGINS_AN_ITEM, 0), at; begin; begin = from(BEGINS_AN_ITEM, at)) {
    const isOpen = begin.index < (notClosedUntil.get(begin[0]) ?? 0);
    const item = isOpen ? null : from(AN_ITEM, begin.index);
    at = begin.index + (item?.[0].length ?? 1);
    if (item) yield item;
    else if (!isOpen)
      notClosedUntil.set(
        begin[0],
        begin.index + (from(IS_NOT_CLOSED, begin.index)?.[0].length ?? 0)
      );
  }
}

/** The arguments of a function as words for the shell: "-rf", dir, dir + "/x". What only the script knows becomes a variable. */
function listed(items = "", hasNames = true) {
  return [...itemsIn(items)]
    .map(([, isJoined, one, other, another, path, name]) => {
      const between = isJoined ? "" : " ";
      if (name)
        return hasNames
          ? `${between}${STANDS_FOR.get(name) ?? `"$${name.replace(/\W/gu, "_")}"`}`
          : "";
      if (path !== undefined) return `${between}"${pathOf(path)}"`;
      if (HOLDS_ONLY_NAMES.test(another ?? "")) return `${between}"${another}"`;
      const text = one ?? other ?? another;
      const several = text.replace(/\\(["'`])/gu, "$1"); // Process.Start("bash", "-c \"rm -rf x\""), system2("rm", "-rf x")
      if (/^-\S{0,99}\s(?:[^'"]|"[^"]*"|'[^']*'){0,4000}$/u.test(several))
        return `${between}${several}`;
      return `${between}'${text.replaceAll("'", "'\\''")}'`;
    })
    .join("");
}

/** What goes on with the text before it: 'rm -rf ' + dir + '/x' is rm -rf ${dir}/x. */
function joined(items = "") {
  return [...itemsIn(items)]
    .map(([, , one, other, another, path, name]) => {
      if (name) return `\${${name.replace(/\W/gu, "_")}}`;
      return path === undefined
        ? (one ?? other ?? another).replace(/\\(["'`])/gu, "$1")
        : pathOf(path);
    })
    .join("");
}

/** The commands that code runs, as lines of shell. */
function linesIn(given, kind) {
  const code = inOneWay(given, kind);
  const found = (pattern) => [...code.matchAll(pattern)].map(([, ...groups]) => groups);
  const first = (groups) => groups.find((one) => one !== undefined);
  const lines = [
    // In exec("ls", "-l", folder), the folder is a word of the command. In exec("ls -l", options), the options are none.
    ...found(COMMAND_IN_A_STRING).map(
      ([text, more, others, list, listInR]) =>
        `${plain(text)}${joined(more)} ${listed(others, !/\s/u.test(text))} ${listed(list ?? listInR)}`
    ),
    ...found(COMMAND_IN_A_LIST).map(
      ([list, goesOn, ...others]) => `${listed(list ?? first(others))}${goesOn ? ' "$_"' : ""}`
    )
  ];
  if (kind === "other") lines.push(...found(COMMAND_IN_BACKQUOTES).map(first).filter(Boolean));
  if (kind === "node") lines.push(...found(COMMAND_IN_A_TEMPLATE).map(first));
  if (kind === "python")
    lines.push(...found(RUNS_ANOTHER_FILE).map(([path]) => `python3 '${path}'`));
  if (kind === "sql") {
    lines.push(
      ...found(COMMAND_IN_SQL).map(([command, ...paths]) => command ?? `psql -f '${first(paths)}'`)
    );
    lines.push(...found(PROGRAM_IN_SQL).map(([command]) => command.replaceAll("''", "'")));
  }
  if (kind === "source") {
    for (const pattern of PROGRAMS_AND_ARGUMENTS)
      lines.push(
        ...found(pattern).map(
          ([program, items]) => `${program} ${listed(items.replace(/\.args?\(/gu, " "))}`
        )
      );
    lines.push(...found(COMMAND_IN_A_CHAIN).map((groups) => joined(first(groups))));
  }
  // "rm -rf #{dir}" in Ruby and Elixir. For the shell, it would be a comment.
  if (kind === "other" || kind === "source")
    return lines.map((line) =>
      line.replace(/#\{[@$]?(\w{0,60})[^{}\n]{0,200}\}/gu, (_, name) => `\${${name || "_"}}`)
    );
  return lines;
}

/** Without the lines that are only a comment. In SQL, one can stand anywhere, but not in a text, and `\! ls --all` holds none. */
function withoutComments(code, kind) {
  if (kind === "sql")
    return code.replace(
      /(^[ \t]*[\\.].*|'(?:[^'\n]|'')*')|--.*|\/\*(?!!)[\s\S]*?(?:\*\/|(?![\s\S]))/gmu,
      "$1 "
    );
  const text = code.replace(
    kind === "python" ? /^[ \t]*#.*$/gmu : /^[ \t]*(?:\/\/|#(?!\S)).*$/gmu,
    ""
  );
  return kind === "other" && /^[ \t]*[\w.]+[ \t]*<-\s/mu.test(text)
    ? text.replace(/(?<![\w.])rm\(/gu, "forget(")
    : text;
}

function lookIntoCode(all, kind, script, depth = 0) {
  const { facts, isOwnFolder, isMadeAgain, lines } = script;
  if (!isNew(script, kind, all, depth)) return [];
  const text = withoutComments(all, kind);
  for (const [, on = "", target, given = target] of text.matchAll(DELETES)) {
    const path = pathWritten(/^\s*(?:\w+\s?=\s?\w+\s*)?$/u.test(given ?? "") ? on : given); // path.unlink(missing_ok=True)
    const word = { text: path ?? "", isOpen: true, isQuoted: true };
    // path.join(root, 'dist'): a folder of the project, wherever that is
    const isFine =
      path !== undefined &&
      waysToFill([word], lines.variables).every((way) =>
        wordsOf(word, way).every((one) =>
          isMadeAgain(one.text.replace(/^\$(?:[\w.$]+|\{[^{}]*\})\//u, ""))
        )
      );
    if (!isFine && !isOwnFolder(`${on} ${given}`)) facts.deletes_data = true;
  }
  if (RUNS_COMMANDS.test(text)) {
    const plainText = inOneWay(text, kind);
    for (const [, line, name] of plainText.matchAll(DELETES_IN_A_STRING))
      lookIntoShell(`${line}${name ? `"$${name}"` : ""}`, script, depth + 1);
    for (const [, other, start, rest] of plainText.matchAll(DELETES_IN_A_LIST))
      if (!other)
        lookIntoShell(`${listed(start)}${rest ? listed(rest) : ' "$_"'}`, script, depth + 1);
  }
  if (deletesInSql(text, kind)) facts.deletes_data = true;
  if (TALKS.test(text)) facts.uses_network = true;
  if (
    READS_ALL_VARIABLES.test(text) ||
    READS_KEY_FILES.test(text.replace(SIGNS_IN_WITH, "")) ||
    goesThroughKeys(text.replace(SIGNS_IN_WITH, ""))
  )
    facts.reads_secrets = true;
  const runsWhatItMakes =
    HIDES.test(text) ||
    (!/^(?:source|sql)$/u.test(kind) && EVALUATES.test(text)) ||
    (kind === "other" && EVALUATES_A_VALUE.test(text)) ||
    (kind === "python" && HIDES_IN_PYTHON.test(text));
  // Every framework imports by a name that it works out, so in a file that a script imports this alone says nothing.
  if (
    (runsWhatItMakes && !lines.isLoaded) ||
    (DECODES.test(text) && (runsWhatItMakes || RUNS_COMMANDS.test(text)))
  )
    facts.hides_code = true;
  if (depth >= MAX_NESTED) return [];
  return linesIn(text, kind).flatMap((line) => [
    ...lookIntoShell(line, script, depth + 1),
    ...startedInside(line, script)
  ]);
}
