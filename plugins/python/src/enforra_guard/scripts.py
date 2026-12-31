"""What the scripts do that a command starts.

`python3 cleanup.py` shows a name, and not what happens. So the script is read here, on your computer, and Enforra gets
a yes or a no to a few questions. No line of it is sent. This file sends nothing at all: guard.py does.

It looks for the usual ways to do something. It runs nothing, does not follow what a script imports, and somebody who
wants to can write code that it does not see through. Where it knows that it cannot see something, it says so.

The plugin for Claude Code has the same in scripts.mjs, in the same order. Both have to give the same answers.
"""

from __future__ import annotations

import errno
import json
import os
import re
import stat
from collections import deque
from collections.abc import Callable, Container, Iterable, Iterator
from dataclasses import dataclass, field, replace
from typing import Any

MAX_SCRIPT_BYTES = 1_000_000
MAX_BYTES = 2_000_000  # of all scripts that one command starts
MAX_SCRIPTS = 20  # that one command starts, together with the scripts that they start
MAX_LOADED = 50  # files of the project that they import
MAX_UPWARDS = 20  # folders in which package.json may lie
MAX_PLACES = 500  # where they may lie
MAX_STARTS = 5_000  # in one script
MAX_FOLDERS = 16
MAX_NESTED = 5  # sh -c "sh -c '...'"
MAX_BRACKETS = 40  # $( $( $( ... ) ) )
MAX_STARTERS = 10  # sudo env nice ...
MAX_VALUES = 30  # of one variable
MAX_VALUE = 300  # letters
MAX_READ = 10  # variables of one `read` that can hold the name of a file, together with its options
MAX_FILLED = 1_000_000  # letters of all the values put in for variables, in the scripts that one command starts

BLANKS = r"\t-\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
LINE_ENDS = r"\n\r\u2028\u2029"


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


def _pattern(text: str, flags: str = "") -> re.Pattern[str]:
    r"""Reads a pattern the way JavaScript does, so that both files can have the same ones: `$` is only the very end,
    `.` stops at every end of a line, `\w` and `\b` know the letters from a to z, and `\s` knows all blanks."""
    meaning = {".": f"[^{LINE_ENDS}]", "$": r"\Z", r"\s": f"[{BLANKS}]", r"\S": f"[^{BLANKS}]"}
    if "s" in flags:
        meaning["."] = r"[\s\S]"
    if "m" in flags:
        meaning.update({"^": f"(?:^|(?<=[{LINE_ENDS}]))", "$": rf"(?=[{LINE_ENDS}]|\Z)"})

    def translated(part: re.Match[str]) -> str:
        return part[0].replace(r"\s", BLANKS) if part[0][0] == "[" else meaning.get(part[0], part[0])

    return re.compile(
        re.sub(r"\\.|\[(?:[^\\\]]|\\.)*\]|[.^$]", translated, text), re.ASCII | (re.IGNORECASE if "i" in flags else 0)
    )


# Stands in a word for what the shell puts in there: the output of `$( )`.
PUT_IN = "$_"
# A whole statement that is put in: a line with nothing but `$CODE` or `$(cat x.sh)`.
IS_PUT_IN = _pattern(
    r"(?:(?:^|[;&|({]|\b(?:then|do|else))\s*|\n(?:(?!\n)\s)*)\$(?:\w+|\{\w+\})\s*(?=$|[;&|\n)}])"
)


@dataclass(frozen=True)
class _Runner:
    """Programs that run a file: the options that hold code instead of a file, the ones that a value follows, and the
    ones that only check it."""

    kind: str
    name: re.Pattern[str]
    code: re.Pattern[str]
    value: re.Pattern[str]
    only_checks: re.Pattern[str] = _pattern(r"(?!)")


RUNS_A_FILE = [
    _Runner(
        "shell",
        name=_pattern(r"^(?:ba|z|da|k|a|fi|c|tc|mk|rba|ya|ok|o|y)?sh[0-9.-]*$"),  # bash, zsh-5.9, ksh93
        code=_pattern(r"^-(?=[a-z]*c)[a-z]+$", "i"),
        value=_pattern(r"^(?:[-+][a-z]*[oO]|--rcfile|--init-file)$"),
        only_checks=_pattern(r"^-(?=[a-z]*n)[a-z]+$"),
    ),
    _Runner(
        "python",
        name=_pattern(r"^(?:i?python|pypy|py)[0-9.]*w?$"),
        code=_pattern(r"^-[bBdEiIOqsSuvx]*c"),
        value=_pattern(r"^-[WX]$"),
    ),
    _Runner(
        "node",
        name=_pattern(r"^(?:node|nodejs|bun|deno|tsx|ts-node)$"),
        code=_pattern(r"^(?:-[pe]|-pe|--(?:eval|print)(?:=.*)?|eval)$", "s"),
        value=_pattern(
            r"^(?:-[CPcr]"
            r"|--(?:require|import|loader|experimental-loader|conditions|project|tsconfig|config|import-map|env-file"
            r"|env-file-if-exists|cwd|preload|watch-path|input-type|title|test-(?:name-pattern|reporter|reporter-destination)))$"
        ),
        only_checks=_pattern(r"^--check$"),
    ),
    _Runner(
        "node",
        name=_pattern(r"^(?:nodemon|ts-node-dev|pm2|forever)$"),
        code=_pattern(r"(?!)"),
        value=_pattern(r"^-(?:[deinwx]|-(?:config|delay|exec|ext|ignore|name|watch))$"),
    ),
    _Runner(
        "other",
        name=_pattern(r"^(?:perl|ruby|lua|luajit|rscript|osascript)[0-9.]*$"),
        code=_pattern(r"^-[0ailnpw]*[eE]"),
        value=_pattern(r"^-[Ir]$"),
    ),
    _Runner(
        "other",
        name=_pattern(r"^php[0-9.]*$"),
        code=_pattern(r"^-[rBRE]$"),
        value=_pattern(r"^-[cdz]$"),
        only_checks=_pattern(r"^-l$"),
    ),
    _Runner(
        "other",
        name=_pattern(r"^(?:pwsh|powershell)$"),
        code=_pattern(r"^-(?:c|command|e|ec|enc|encodedcommand)$", "i"),
        value=_pattern(r"^-(?:ExecutionPolicy|ep|ex)$", "i"),
    ),
]
RUNS_NO_FILE = re.compile(rf"(?!{'|'.join(runner.name.pattern for runner in RUNS_A_FILE)})", re.ASCII)
IS_SQL = _pattern(r"\.sql$", "i")
# What they read from outside is SQL, whatever the file is called: `mysql shop < dump`.
GETS_SQL = _words("psql mysql mariadb sqlite3 duckdb sqlcmd clickhouse-client cockroach usql")
# So is the file behind their -f. With mysql, this letter means something else.
NAMES_SQL = _words("psql duckdb cockroach usql snowsql")
# Nobody can say here what scripts in these languages do: Tcl, Haskell, Crystal, Nim, Zig, OCaml, Racket, Clojure, Raku,
# Nushell, and those of Windows.
IS_NOT_KNOWN = _pattern(r"^(?:r(?:un)? )?\S+\.(?:tcl|exp|l?hs|cr|nim|zig|ml|rkt|clj|raku|nu|vbs|bat|cmd)$", "i")
# They do many things. A file is run where all of this stands behind their name, and options do not count:
# `go run x.go`, `java -cp lib X.java`, `psql shop -f x.sql`, `mysql shop < x.sql`.
RUNS_A_SOURCE = {
    "go": _pattern(r"^run \S+\.go$", "i"),
    "java": _pattern(r"^\S+\.java$", "i"),
    "swift": _pattern(r"^\S+\.swift$", "i"),
    **dict.fromkeys(("kotlin", "kotlinc"), _pattern(r"^\S+\.kts$", "i")),
    "groovy": _pattern(r"^\S+\.groovy$", "i"),
    "dotnet": _pattern(r"^(?:(?:run|script) )?\S+\.csx?$", "i"),
    "dart": _pattern(r"^(?:run )?\S+\.dart$", "i"),
    "elixir": _pattern(r"^\S+\.exs?$", "i"),
    "mix": _pattern(r"^run \S+\.exs?$", "i"),
    "julia": _pattern(r"^\S+\.jl$", "i"),
    **dict.fromkeys(("scala", "scala-cli"), _pattern(r"^(?:run )?\S+\.sc(?:ala)?$", "i")),
    "rust-script": _pattern(r"^\S+\.rs$", "i"),
    **dict.fromkeys(("awk", "gawk", "mawk"), _pattern(r"^\S+\.awk$", "i")),
    "rails": _pattern(r"^r(?:unner)? \S+\.rb$", "i"),
    "jupyter": _pattern(r"^(?:execute|nbconvert) \S+\.ipynb$", "i"),
    **dict.fromkeys(
        ("jupyter-execute", "jupyter-nbconvert", "nbconvert", "papermill"), _pattern(r"^\S+\.ipynb$", "i")
    ),
    **dict.fromkeys(("mongosh", "mongo"), _pattern(r"^(?:\S+ )?\S+\.js$", "i")),
    **dict.fromkeys(
        "psql mysql mariadb sqlite3 duckdb sqlcmd clickhouse-client cockroach usql snowsql bq wrangler prisma".split(),
        IS_SQL,
    ),
    **dict.fromkeys(
        "tclsh wish expect runghc runhaskell crystal nim zig ocaml racket clojure clj bb raku cscript wscript "
        "nu".split(),
        IS_NOT_KNOWN,
    ),
}
# The file that one of these options names is run as well, before the script.
RUNS_FIRST = _pattern(r"^(?:-r|--(?:require|import|loader|experimental-loader|preload|rcfile|init-file))(?:=(.*))?$", "s")
# `coverage run x.py`, `python3 -m pdb x.py`.
RUNS_PYTHON = _pattern(
    r"^(?:i?pdb|pudb|cprofile|profile|trace|coverage|debugpy|viztracer|pyinstrument|scalene|kernprof|line_profiler"
    r"|memory_profiler|mprof|torchrun|torch\.distributed\.(?:run|launch)|accelerate(?:\.commands\.launch)?|streamlit"
    r"|chainlit|marimo)$"
)
# Modules that are installed. Another one after `git pull` may be a file that has just come.
INSTALLED_MODULES = _words(
    "alembic black build celery compileall coverage django ensurepip flake8 flask gunicorn http ipykernel isort json "
    "jupyter mkdocs mypy notebook nox pip pre_commit py_compile pylint pytest ruff site sphinx sysconfig tarfile "
    "timeit tox twine unittest uv uvicorn venv virtualenv wheel zipfile"
)
# `a() {`, `function a`
DEFINES_A_FUNCTION = _pattern(r"^[ \t]*(?:function[ \t]+[\w:.-]+|[\w:.-]+[ \t]*\(\))", "m")
IS_SCRIPT = _pattern(r"\.(?:sh|bash|zsh|ksh|pyw?|[cm]?[jt]sx?|rb|pl|php|lua|ps1)$", "i")

# They start the program that is named after them. The letters are their options that a value follows.
STARTERS = {
    "sudo": "CDRTUghpu", "doas": "Cu", "env": "Cu", "nohup": "", "timeout": "ks", "gtimeout": "ks", "nice": "n",
    "ionice": "cnp", "setsid": "", "stdbuf": "eio", "command": "", "exec": "a", "builtin": "", "time": "fo",
    "xargs": "EILPadns", "caffeinate": "tw", "busybox": "",
    "noglob": "", "nocorrect": "", "repeat": "", "-": "",  # zsh
}  # fmt: skip
# `uv run python x.py`, `npx tsx x.ts`.
PACKAGE_RUNNERS = _words("uv uvx poetry pipenv pipx pdm rye hatch conda npx bunx npm pnpm yarn bun bundle")
BEFORE_A_COMMAND = _words("if then elif else while until do ! { coproc always")
# Words of the shell itself. After most of them, a command or another one can follow.
OWN_WORDS = _words(
    "if then elif else fi while until do done { } ! time coproc always for foreach select repeat function case esac [["
)
# sh does not know these.
NOT_IN_SH = _words("time coproc always foreach select function [[")
# Behind them stands a name or a number, and then one of the shell's own words again: `for x do`, `coproc N {`,
# `repeat 3 {`.
TAKES_A_NAME = _words("for foreach select repeat coproc function")
# `x=1`, `x[0]+=1`
IS_A_VALUE = _pattern(r"^\w+(?:\[[^=]*\])?\+?=")
# They do not read everything alike: bash, sh as on Debian, and zsh as on a Mac.
SHELLS = ("bash", "sh", "zsh")
# Two words in a row, a path or the name of a file. No sum looks like that.
LOOKS_LIKE_A_COMMAND = _pattern(
    r"""[\w)\]}"']\s+[\w$~./"'`({]|(?:^|[\s;&|(])[.~]{0,2}/|(?<!\w)\d*[a-z_]\w*\.\w""", "i"
)
# They start a program or a line of shell that stands somewhere in their arguments: `flock lock ./x.sh`,
# `su -c 'python3 x.py'`.
PASS_ON = _words(
    "su runuser sg script tmux screen watch parallel trap flock strace ltrace taskset chrt chroot unshare nsenter "
    "setarch systemd-run xvfb-run dbus-run-session unbuffer entr at start-stop-daemon firejail bwrap"
)
# The same on another computer or in a container. A file that lies here as well is taken for the same one.
PASS_ON_ELSEWHERE = _words("ssh docker podman nerdctl kubectl oc vagrant multipass")
# What every shell reads in the same way where it looks for the end of a sum: `$(a ")")`, `${a}`, "a", `a`, (a) and [a].
HAS_ONE_MEANING = _pattern(
    r"""\$\([^()"'`\\]*(?:(?:\\.|'[^'$]*(?:\$(?!\()[^'$]*)*'"""
    r"""|"[^"\\$`]*(?:(?:\\[^$]|\\?\$(?![({]))[^"\\$`]*)*")[^()"'`\\]*)*\)"""
    r"""|\$\{[^(){}"'`\\]*\}|(["'])[^()\[\]{}"'`\\]*\1|`[^`()\[\]\\]*`"""
    r"""|\([^()\[\]{}"'`\\]*\)|\[[^()\[\]{}"'`\\]*\]""",
    "s",
)
# What stands after them is only a text.
ONLY_TEXT = _words(
    "echo printf grep egrep fgrep zgrep rg ag ack pgrep pkill log info warn warning error err die fail fatal say note "
    "debug success usage msg"
)
# `git commit -m "..."`, `gh pr create --body "..."`.
TAKES_A_MESSAGE = _words("git gh glab hg svn jj")
IS_A_MESSAGE = _pattern(r"^(?:-[a-zA-Z]*[bmnt]|--(?:body|description|grep|message|notes|subject|title))$")

# Programs that the system or a package manager put there.
INSTALLED = _pattern(r"^/(?:usr/(?:local/)?|opt/homebrew/)?s?bin/")
# Every shell of yours reads these when it starts, so a command that reads them again changes nothing.
STARTS_WITH = _pattern(
    r"^(?:\.(?:bashrc|bash_profile|profile|zshrc|zprofile|zshenv)|\.nvm/nvm\.sh|\.cargo/env"
    r"|(?:mini|ana)conda3/etc/profile\.d/conda\.sh)$"
)

# They bring files from elsewhere or put back others, so what lies there now may not be what will run.
BRINGS_FILES = {
    "git": _pattern(
        r"^(?:checkout|switch|pull|merge|rebase|reset|restore|apply|am|stash|cherry-pick|revert|clone|submodule)$"
    ),
    **dict.fromkeys(("tar", "bsdtar"), _pattern(r"^(?:--extract|-?(?=[a-zA-Z]*x)[a-zA-Z]+)$")),
    "cpio": _pattern(r"^(?:--extract|-(?=[a-zA-Z]*i)[a-zA-Z]+)$"),
    "curl": _pattern(r"^(?:-(?=[a-zA-Z]*O)[a-zA-Z]+|--remote-name(?:-all)?)$"),
    **dict.fromkeys(
        "wget aria2c unzip 7z 7za 7zz unrar gunzip bunzip2 unxz unzstd uudecode patch svn hg".split(), _pattern(r"^")
    ),
    **dict.fromkeys(("gzip", "bzip2", "xz", "zstd"), _pattern(r"^-[a-z]*d")),
    "aws": _pattern(r"^(?:cp|sync|get-object)$"),
    "gsutil": _pattern(r"^(?:cp|rsync)$"),
    "gcloud": _pattern(r"^(?:cp|rsync|scp)$"),
    "gh": _pattern(r"^(?:download|clone|checkout)$"),
    **dict.fromkeys(("docker", "kubectl"), _pattern(r"^cp$")),
    "rclone": _pattern(r"^(?:copy|copyto|sync)$"),
}

FETCHES = _words("curl wget aria2c scp rsync base64 xxd openssl gpg")
# They change the files that they are given.
EDITS = _words("tee ed ex vi vim nvim sponge truncate")
# Code that writes a file. If it names the script, the script is another one afterwards.
WRITES_FILES = _pattern(r"""["'][wax]b?\+?["']|write|cop(?:y|ie)|renam|mov|replace\(""", "i")
# `eval "$(ssh-agent)"` and the like set up the shell.
SETS_UP = _words(
    "ssh-agent gpg-agent keychain brew pyenv rbenv nodenv jenv goenv direnv fnm mise rtx asdf starship conda mamba "
    "micromamba opam dircolors zoxide minikube docker-machine luarocks"
)

# What a build makes again, seen from the folder of the project.
MADE_AGAIN = _pattern(
    r"^(?:\./(?:\.\./){0,5})?(?:(?:[\w@-][\w.@-]*|\*\*?)/){0,4}"
    r"(?:node_modules|dist|build|out|target|coverage|tmp|temp|__pycache__"
    r"|htmlcov|test-results|playwright-report|\.?venv|[\w.*-]{1,60}\.egg-info"
    r"|\.(?:cache|next|nuxt|output|svelte-kit|turbo|pytest_cache|mypy_cache|ruff_cache|parcel-cache|tox|nyc_output))"
    r"(?:/|$)|^/(?:var/)?tmp/[^/]|\.(?:log|tmp|py[co]|pid|sock)$"
)
# `./..` is what `$(cd "$(dirname "$0")/.." && pwd)` becomes. Such a script knows where its project is. `../dist` can be
# anywhere.
FROM_THE_SCRIPT = _pattern(r"^\./(?:\.\./)+")

# Files that hold keys and passwords. The public half of a key, the names of known computers and an example file hold
# none.
KEY_FILES = (
    r"\.ssh/(?!(?:known_hosts|config|authorized_keys)\b|[\w.*${}#-]{0,99}\.pub\b)"
    r"|\bid_(?:(?:rsa|dsa|ecdsa|ed25519)\b|\*)(?!\.pub)|(?<![\w.-])\.\w[\w.-]{0,40}/\.?credentials\b"
    r"|\.aws/(?:sso|[*{$])|\.netrc\b|\.pgpass\b|\.git-credentials\b|\.kube/(?:config|[*{$])"
    r"|\.docker/(?:config\.json|[*{$])|\.gnupg/|\.config/(?:gcloud|gh)/|\.vault-token\b|(?<![\w\s])\.pypirc\b"
    rf"|(?:~|HOME\}}?|/root|/(?:home|Users)/[\w.-]{{1,40}}|{re.escape(os.path.expanduser('~'))})/\.npmrc\b"
    r"|\.(?:ba|z)sh_history\b|\.password-store/"
    r"|\.azure/\w{0,40}[tT]oken|\.codex/auth\.json|/etc/shadow\b|/proc/[^/\s]{1,20}/environ\b|\bLogin Data\b"
    r"|\b(?:key4\.db|logins\.json)\b"
)
# `tar czf x.tgz ~/.ssh` takes all of them. In `~/.aws/*`, `~/.aws/{credentials,config}` and `~/.aws/$name`, some of
# them are.
IS_KEY_FOLDER = _pattern(
    r"(?:^|/)\.(?:ssh|aws|gnupg|kube|docker|password-store|config/(?:gcloud|gh))(?:\.(?:bak|backup|old|orig))?/?$"
)
IS_HOME = _pattern(r"^(?:(?:~|\$(?:HOME|\{HOME\})|/root|/(?:home|Users)(?:/[^/]+)?)/?|/)$")
SETTINGS_FILE = r"""(?:^|[/@'"`])\.env(?!\.(?:example|sample|template|dist|defaults))(?:\.[\w-]+)?$"""
IS_KEY_FILE = _pattern(rf"{KEY_FILES}|{SETTINGS_FILE}")
IS_SETTINGS_FILE = _pattern(SETTINGS_FILE)

NOTHING_FOUND = {
    "deletes_data": False,
    "reads_secrets": False,
    "uses_network": False,
    "hides_code": False,
    "not_read": False,
}


def _is_home(path: str) -> bool:
    """`tar czf - ~`, `rsync -a /root/ host:x` and a copy of the whole disk take all of them as well."""
    return IS_HOME.match(path) is not None or path.removesuffix("/") == os.path.expanduser("~")


@dataclass(frozen=True)
class Found:
    """What Enforra gets to know, and `seen`, which stays here: it is different as soon as one of the files is, and the
    same in all our plugins and on every computer."""

    facts: dict[str, bool]
    seen: str


def look_into_scripts(command: str, folder: str, is_powershell: bool = False) -> Found | None:
    """What the scripts do that this command starts in this folder, or None when it starts none."""
    try:
        return _read_scripts(command, folder, is_powershell)
    except Exception:  # whatever it was, the script was not read
        return Found({**NOTHING_FOUND, "not_read": True}, "failed")


def _note(seen: list[Any]) -> str:
    """As JavaScript writes it, too."""
    return json.dumps(seen, ensure_ascii=False, separators=(",", ":"))


def _read_scripts(command: str, folder: str, is_powershell: bool) -> Found | None:
    facts = dict(NOTHING_FOUND)
    seen: list[Any] = []
    known: dict[tuple[str, str], bool] = {}  # and whether they show all variables on the screen
    libraries: set[str] = set()
    loaded: set[tuple[str, str]] = set()
    asked: set[tuple[Any, ...]] = set()
    size = 0
    shared = _Shared()
    # The command itself is sent, so only its scripts are looked into. `is_own`: it is the command and no script.
    started = _started_by(command, [folder], _Lines(shared, is_powershell=is_powershell))
    waiting = deque([(started.scripts, started.folders, True, False)])

    def from_here(path: str) -> str:
        try:
            return os.path.relpath(path, folder).replace(os.sep, "/")
        except ValueError:  # on another drive of Windows
            return path.replace(os.sep, "/")

    def look_into_loaded(file: _File, kind: str, folders: list[str], given: _Lines) -> None:
        nonlocal size
        for one, part in _loaded_by(file, kind, folders):
            if (one.path, part) in loaded:
                continue
            loaded.add((one.path, part))
            seen.append([from_here(one.path), one.state if one.text is None else one.text])
            size += len(part)
            around = _once([*folders, os.path.dirname(one.path)])
            if one.text is None or size > MAX_BYTES:
                facts["not_read"] = True
            else:
                inner = _look_into(part, kind, around, facts, replace(given, is_loaded=True))
                waiting.append((inner, around, False, True))

    while waiting:
        scripts, folders, is_own, are_caught = waiting.popleft()
        for script in scripts:
            if script.is_unseen and script.is_maybe == THERE:
                continue
            is_caught = not is_own and (are_caught or script.is_caught)
            places = tuple(script.paths or ())
            question = (
                script.kind, places, script.entry, script.is_inline and script.text, script.is_unseen, script.is_maybe,
                script.is_library, is_caught,
            )  # fmt: skip
            if question in asked:
                continue
            asked.add(question)
            if len(known) >= MAX_SCRIPTS or len(asked) > MAX_PLACES:
                return Found({**facts, "not_read": True}, _note([*seen, "more"]))
            if script.is_inline:
                code = _File(places[0], text=script.text)
                around = _once([*folders, os.path.dirname(code.path)])
                look_into_loaded(code, script.kind or "", around, _Lines(shared, is_caught=True, can_be_called=True))
                continue
            if script.entry:
                found = _lines_of_packages(script.paths or [], script.entry, script.text)
            elif script.text is None:
                found = _files_at(script.paths or [])
            else:
                found = [_File(script.paths[0] if script.paths else "", text=script.text)]
            is_shell = script.kind in (None, "shell")  # `python3 folder` runs what is in there
            files = [file for file in found if not (file.is_no_file and (script.is_maybe or (is_shell and not is_own)))]
            if script.is_maybe and not files:
                continue  # `python3 -m pytest`, `apt install python3 nodejs`
            if script.is_unseen:  # the path is not written there, or the command changes the file before it runs
                facts["not_read"] = True
                seen.append("unseen")
                continue
            if not files and is_own:
                facts["not_read"] = True
                seen.append(["missing", *map(from_here, script.paths or ())])
            for file in files:
                text = file.text
                language = script.kind or ("" if text is None else _kind_of(file.path, text))
                same = (language, file.path)
                has_functions = DEFINES_A_FUNCTION.search(text or "") is not None
                can_be_called = has_functions and not is_own  # by the script that loads it
                if same in known:  # a file can be run twice, as `bash x; python3 x`, or `./x; ./x | curl ...`
                    if (is_caught or can_be_called) and known[same]:
                        facts["reads_secrets"] = True
                    continue
                if script.is_library and has_functions:  # nobody can say here which of them the script uses
                    if file.path in libraries:
                        continue
                    libraries.add(file.path)
                    size += len(text or "")
                    if size > MAX_BYTES:
                        facts["not_read"] = True
                    else:
                        seen.append([from_here(file.path), text])
                    continue
                known[same] = False
                seen.append([from_here(file.path), file.state if text is None else text])
                size += len(text or "")
                if text is None or language == "unknown" or size > MAX_BYTES:
                    facts["not_read"] = True
                    continue
                around = _once([*folders, os.path.dirname(file.path)])
                # What it hands over itself does not count for it.
                lines = _Lines(shared, frozenset(shared.passed_on), is_caught, can_be_called)
                shared.shows_all = False
                try:
                    inner = _look_into(text, language, around, facts, lines)
                    waiting.append((inner, around, False, is_caught or language != "shell"))
                    known[same] = shared.shows_all
                    look_into_loaded(file, language, around, lines)
                except Exception:  # `seen` has its text, so a change is noticed all the same
                    facts["not_read"] = True
                if shared.left < 0:
                    facts["not_read"] = True
    return Found(facts, _note(seen)) if seen else None


@dataclass
class _File:
    path: str
    text: str | None = None
    state: str = ""
    is_no_file: bool = False


def _files_at(paths: Iterable[str]) -> list[_File]:
    """Of the places where it may lie, those where there is a file."""
    files = []
    for path in paths:
        try:
            info = os.stat(path)
        except (OSError, ValueError) as problem:  # a ValueError for a name that no file can have
            if not _says_that_nothing_is_there(problem):
                files.append(_File(path, state=type(problem).__name__))
            continue
        if not stat.S_ISREG(info.st_mode):
            files.append(_File(path, state="no file", is_no_file=True))
            continue
        file = _File(path, state=f"{info.st_size} {info.st_mtime_ns}")
        files.append(file)
        if info.st_size > MAX_SCRIPT_BYTES:
            continue
        try:
            with open(path, "rb") as script:
                content = script.read(MAX_SCRIPT_BYTES + 1)
        except OSError:
            continue
        if len(content) <= MAX_SCRIPT_BYTES and b"\0" not in content:  # with a zero, it is a program
            file.text = content.decode("utf-8", "replace")
    return files


def _says_that_nothing_is_there(problem: Exception) -> bool:
    if not isinstance(problem, OSError):
        return False
    # 123: Windows says so about names with a character such as `*`.
    return problem.errno in (errno.ENOENT, errno.ENOTDIR) or getattr(problem, "winerror", None) == 123


# The files that a script imports ---------------------------------------------------------------------------------------

# `import x from './x.js'`, `export { a } from './a'`, `require('./x')`, `await import('../x.mjs')`. A type is gone when
# the code runs.
IMPORTS = _pattern(
    r"""(?<![\w.$])(?:(?:import|export)\s{1,9}([^"';]{0,500}?)\s{0,9}from|import|require)\s{0,9}\(?\s{0,9}"""
    r"""["'](\.{1,2}/[^"'\n]{1,300})["']"""
)
IMPORTS_A_TYPE = _pattern(
    r"""(?<![\w.$])(?:import|export)\s{1,9}type\s[^;"']{0,500}["'][^"'\n]{0,300}["']"""
)
# `import tools.cleaner as c, x`, `from .tools import (a, b as c)`
IMPORTS_IN_PYTHON = _pattern(
    r"^[ \t]*(?:import[ \t]+([\w.]+(?:[ \t]+as[ \t]+\w+)?(?:[ \t]*,[ \t]*[\w.]+(?:[ \t]+as[ \t]+\w+)?)*)"
    r"|from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]*(\([^)]{0,4000}\)|[^\n#;]{1,1000}))",
    "m",
)
# They hand on names from other files. So does every `export { a } from './a'`.
HANDS_ON = _pattern(r"^(?:__init__\.py|index\.[cm]?[jt]sx?)$")
EXPORTS_FROM = _pattern(
    r"""(?<![\w.$])export\s{1,9}[^"';]{0,500}?\s{0,9}from\s{0,9}["'][^"'\n]{1,300}["']"""
)
# A line that belongs to the one before it.
GOES_ON = _pattern(r"^(?:[\s)\]}]|(?:else|elif|except|finally|catch)\b|$)")
# A function or a class, and its name.
DEFINES = _pattern(
    r"^(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?(?:def\s+|function\s*\*?\s*)(\w+)|(?:abstract\s+)?class\s+(\w+)"
    r"|(?:const|let|var)\s+(\w+)(?:\s*:[^=\n]{0,200})?\s*=\s*(?:async\b\s*)?"
    r"(?:function\b|\([^\n]*(?:=>|[({,]\s*$)|\w+\s*=>))"
    r"|^(?:module\.)?exports\.(\w+)\s*=\s*(?:async\b\s*)?(?:function\b|\([^\n]*(?:=>|[({,]\s*$)|\w+\s*=>)"
)
# `export default function wipe() {`: whoever imports it gives it a name of their own.
IS_DEFAULT = _pattern(r"^(?:export\s+default\b|(?:module\.)?exports\.default\s*=)")
# `clean`, `clean, { a }`, `{ default as clean }`
TAKES_DEFAULT = _pattern(r"^\s*[^\s{}*,]+\s*(?:,|$)|\bdefault\b")
# `if __name__ == "__main__":` runs only when the file is started itself.
ONLY_WHEN_STARTED = _pattern(r"^if\s*\(?\s*(?:__name__\s*==|require\.main\s*===|import\.meta\.(?:main|url)\b)")
WORDS = _pattern(r"[A-Za-z_]\w*")
LISTED_NAME = _pattern(r"""(["'])[\w.]{0,99}\1""")
BETWEEN_NAMES = _pattern(r"[(),]")
A_NAME = _pattern(r"\w+")
A_MODULE = _pattern(r"[\w.]+")
ENDINGS = ("js", "mjs", "cjs", "ts", "tsx", "jsx", "mts", "cts")
IS_JAVASCRIPT = _pattern(r"\.[cm]?[jt]sx?$")
ENDS_LIKE_JAVASCRIPT = _pattern(r"\.([cm]?)js(x?)$")


def _loaded_by(script: _File, kind: str, folders: list[str]) -> list[tuple[_File, str]]:
    """The files of the project that a script imports, and what runs of them: everything on the first level, and the
    functions and classes with a name that the script uses. Packages are not looked into, and neither is what these files
    import in turn. With more files than we look into, the last one has no text: nobody can say what the others do."""
    if kind not in ("python", "node"):
        return []
    found: dict[str, tuple[_File, str]] = {}
    with_default: set[str] = set()
    names_in = _lists_of_folders()
    text = script.text or ""
    names = set(WORDS.findall(IMPORTS.sub(r" \1 ", text)))  # without the name of the file
    waiting: deque[tuple[str, str, set[str] | None]] = deque([(script.path, text, None)])
    while waiting:
        path, text, wanted = waiting.popleft()
        for place, is_default in _imported_by(path, text, kind, folders, names_in, wanted, names).items():
            if place == script.path or (place in found and (place in with_default or not is_default)):
                continue
            if place not in found and len(found) >= MAX_LOADED:
                return [*found.values(), (_File(place, state="more"), "")]
            files = [found[place][0]] if place in found else _files_at([place])
            file = files[0] if files else _File(place)
            part = _part_that_runs(file.text or "", names, is_default)
            found[place] = (file, part)
            if is_default:
                with_default.add(place)
            code = part if HANDS_ON.match(os.path.basename(place)) else "\n".join(EXPORTS_FROM.findall(part))
            if code:
                own = IMPORTS_IN_PYTHON.sub(" ", IMPORTS.sub(" ", part))
                own = LISTED_NAME.sub(" ", own)  # __all__ = ["a", "b"] lists every name
                handed_on = {*names, *WORDS.findall(own)}
                waiting.append((place, code, {*handed_on, "default"} if is_default else handed_on))
    return list(found.values())


def _lists_of_folders() -> Callable[[str], frozenset[str]]:
    """What lies in a folder. Each is read once."""
    lists: dict[str, frozenset[str]] = {}

    def names_in(folder: str) -> frozenset[str]:
        if folder not in lists:
            try:
                lists[folder] = frozenset(os.listdir(folder))
            except (OSError, ValueError):
                lists[folder] = frozenset()
        return lists[folder]

    return names_in


def _imported_by(
    path: str,
    text: str,
    kind: str,
    folders: list[str],
    names_in: Callable[[str], frozenset[str]],
    wanted: set[str] | None,
    used: set[str],
) -> dict[str, bool]:
    """The files, and whether their default export is used. With `wanted`, only those that one of these names comes
    from."""
    code = _without_comments(text, kind)

    def is_wanted(names: str | None) -> bool:
        return wanted is None or names is None or "*" in names or not wanted.isdisjoint(WORDS.findall(names))

    if kind == "python":
        return _modules_of(code, path, folders, names_in, is_wanted)
    targets: dict[str, bool] = {}
    for one in IMPORTS.finditer(IMPORTS_A_TYPE.sub(" ", code)):
        names, to = one.groups()
        if not is_wanted(names):
            continue
        if names is None or "*" in names:  # `lib.default()`
            is_default = "default" in (used if wanted is None else wanted)
        else:
            is_default = TAKES_DEFAULT.search(names) is not None
        target = _resolve(os.path.dirname(path), to)
        targets[target] = targets.get(target, False) or is_default
    found = {}
    for target, is_default in list(targets.items())[:MAX_PLACES]:
        folder, name = os.path.split(target)
        near = names_in(folder)
        # './x.js' can be x.ts, and './x' can be x.js, x.ts or x/index.js.
        files = [name, ENDS_LIKE_JAVASCRIPT.sub(r".\1ts\2", name), *(f"{name}.{end}" for end in ENDINGS)]
        file = next((one for one in files if IS_JAVASCRIPT.search(one) and one in near), None)
        if file:
            found[os.path.join(folder, file)] = is_default
        elif name in near:
            inside = names_in(target)
            index = next((f"index.{end}" for end in ENDINGS if f"index.{end}" in inside), None)
            if index:
                found[os.path.join(target, index)] = is_default
    return found


def _modules_of(
    code: str,
    path: str,
    folders: list[str],
    names_in: Callable[[str], frozenset[str]],
    is_wanted: Callable[[str | None], bool],
) -> dict[str, bool]:
    """`from tools.cleaner import wipe` runs tools/__init__.py and tools/cleaner.py, or tools/cleaner/__init__.py and
    tools/cleaner/wipe.py."""
    roots = [*folders, *(os.path.join(folder, "src") for folder in folders)]
    modules: dict[str, list[str]] = {}  # and where they may lie
    for one in IMPORTS_IN_PYTHON.finditer(code):
        plain, dots, origin, names = one[1], one[2] or "", one[3] or "", one[4] or ""
        if plain:
            for each in plain.split(","):
                if is_wanted(each) and (called := A_MODULE.search(each)):
                    modules[called[0]] = roots
        elif is_wanted(names):
            up = "../" * (min(len(dots), MAX_UPWARDS) - 1)
            start = [_resolve(os.path.dirname(path), up)] if dots else roots
            every = [A_NAME.search(each) for each in BETWEEN_NAMES.split(names) if is_wanted(each)]
            for module in (origin, *(f"{origin}.{called[0]}" for called in every if called)):
                modules[f"{dots}{module}"] = start
    found = []
    for module, places in list(modules.items())[:MAX_PLACES]:
        for place in places:
            folder = place
            if module.startswith(".") and "__init__.py" in names_in(folder):  # from . import wipe
                found.append(os.path.join(folder, "__init__.py"))
            for name in filter(None, module.split(".")):
                near = names_in(folder)
                if f"{name}.py" in near:
                    found.append(os.path.join(folder, f"{name}.py"))
                if name not in near:
                    break
                folder = os.path.join(folder, name)
                if "__init__.py" in names_in(folder):
                    found.append(os.path.join(folder, "__init__.py"))
    return dict.fromkeys(found, False)


def _part_that_runs(text: str, names: set[str], is_default_used: bool) -> str:
    """Everything on the first level of a file, and the functions and classes there with one of these names. One of them
    can use the next one."""
    blocks = _blocks_of(text)
    by_name: dict[str, list[int]] = {}
    for at, (name, *_) in enumerate(blocks):
        if name is not None:
            by_name.setdefault(name, []).append(at)
    waiting = [
        at for at, (name, is_default, _) in enumerate(blocks) if name is None or (is_default and is_default_used)
    ]
    used = set(waiting)

    def use(name: str) -> None:
        more = by_name.pop(name, [])
        used.update(more)
        waiting.extend(more)

    for name in names:
        use(name)
    while waiting:
        for name in WORDS.findall(blocks[waiting.pop()][2]):
            use(name)
    return "\n".join(block for at, (*_, block) in enumerate(blocks) if at in used)


def _blocks_of(text: str) -> list[tuple[str | None, bool, str]]:
    """A file in pieces: each function and class of the first level with its name, and the lines between them without
    one. And whether it is the default export."""
    names: list[tuple[str | None, bool]] = []
    blocks: list[list[str]] = []
    is_decorated = False
    for line in text.split("\n"):
        if blocks and GOES_ON.match(line):
            blocks[-1].append(line)
            continue
        found = DEFINES.match(line)
        name = next((one for one in found.groups() if one), None) if found else None
        own = (name, IS_DEFAULT.match(line) is not None)
        if is_decorated:
            names[-1] = own
            blocks[-1].append(line)
        else:
            names.append(own)
            blocks.append([line])
        is_decorated = line.startswith("@")
    return [
        (*own, "\n".join(lines))
        for own, lines in zip(names, blocks, strict=True)
        if not ONLY_WHEN_STARTED.match(lines[0])
    ]


# What a file is written in ---------------------------------------------------------------------------------------------

# #!/bin/sh, #!/usr/bin/env -S x=1 uv run, and in the next line #! nix-shell -i bash
FIRST_LINE = _pattern(
    r"^#![ \t]*(?:\S*/env[ \t]+(?:-S[ \t]*)?(?:(?:\w+=\S*|-u[ \t]+\w+|-\w+)[ \t]+)*)?(\S+)"
    r"(?:.*\n#![ \t]*nix-shell\b.*?[ \t]-i[ \t]*(\S+))?"
)
# Programs that are known here only from such a line.
KIND_OF_ANOTHER = {
    "uv": "python",
    **dict.fromkeys(("bats", "zunit", "atf-sh", "openrc-run"), "shell"),
    "julia": "other",
    **dict.fromkeys(
        "awk gawk mawk swift kotlin groovy elixir scala scala-cli dart dotnet rust-script".split(), "source"
    ),
}
HOLDS_A_SOURCE = _pattern(r"\.(?:go|java|swift|kts|groovy|csx?|dart|exs?|sc(?:ala)?|rs|awk)$", "i")
IS_FOR_NODE = _pattern(r"\.[cm]?[jt]sx?$")


def _kind_of(path: str, text: str) -> str:
    """What a file is written in that is started by itself. Without an ending and a first line that say it, it is the
    shell."""
    if path.lower().endswith(".ipynb"):
        return "notebook"
    if path.lower().endswith((".py", ".pyw")):
        return "python"
    if IS_SQL.search(path):
        return "sql"
    if HOLDS_A_SOURCE.search(path):
        return "source"
    if IS_NOT_KNOWN.match(HAS_BLANKS.sub("_", os.path.basename(path))):
        return "unknown"
    found = FIRST_LINE.match(text)
    name = _name_of(found[2] or found[1]) if found else ""
    runner = _runner_of(name)
    kind = runner.kind if runner else KIND_OF_ANOTHER.get(name)
    if kind:
        return kind
    if IS_FOR_NODE.search(path):
        return "node"
    if name:
        return "unknown"
    return "other" if path.endswith((".rb", ".pl", ".php", ".lua", ".ps1", ".jl")) else "shell"


IS_FOUND_BY_ZSH = _pattern(r"^=(?=\w)")


def _name_of(program: str) -> str:
    """Small letters, because `PYTHON3` is the same program on a Mac. `=python3` is as well, in zsh."""
    if program.isalnum():
        return program.lower()
    name = os.path.basename(program.rstrip(os.sep + (os.altsep or "")))
    return IS_FOUND_BY_ZSH.sub("", name).lower().removesuffix(".exe")


def _runner_of(name: str) -> _Runner | None:
    if RUNS_NO_FILE.match(name):  # nearly all of them, and this is asked for every word
        return None
    return next((runner for runner in RUNS_A_FILE if runner.name.match(name)), None)


def _is_starter(name: str) -> bool:
    if (name in STARTERS and name != "-") or name in PASS_ON or name in PACKAGE_RUNNERS or name == "find":
        return True
    return _runner_of(name) is not None


def _once(values: Iterable[str]) -> list[str]:
    """Each of them only once, in the same order."""
    return list(dict.fromkeys(values))


# Which scripts a command starts ---------------------------------------------------------------------------------------


@dataclass(eq=False, slots=True)
class _Word:
    """`is_open` when only the shell knows what it becomes: a variable, a `*`, or what another command writes (PUT_IN,
    and `by` that command, `is_file` for `<(a)`)."""

    text: str = ""
    is_open: bool = False
    is_quoted: bool = False
    is_more: bool = False  # it stands after `>>`
    by: list[_Command] | None = None
    is_filled: bool = False  # something was put in for its variables
    is_folder: bool = False  # `find ~/.ssh`
    is_file: bool = False
    # The text while it is still read, as (((None, "a"), "b"), "c"), and how long it is: one more piece and a copy cost
    # nothing, however long it is.
    pieces: tuple[Any, str] | None = None
    size: int = 0
    braces: int = 0  # that are open in it
    is_value: bool | None = field(default=None, init=False)  # `x=1`, as soon as somebody wants to know


def _joined(pieces: tuple[Any, str] | None) -> str:
    if pieces and pieces[0] is None:
        return pieces[1]
    texts = []
    while pieces:
        pieces, more = pieces
        texts.append(more)
    return "".join(reversed(texts))


def _copy_of(word: _Word | None) -> _Word | None:
    return word and _Word(
        word.text, word.is_open, word.is_quoted, word.is_more, word.by, is_file=word.is_file, pieces=word.pieces,
        size=word.size, braces=word.braces,
    )  # fmt: skip


@dataclass(eq=False, slots=True)
class _Command:
    words: list[_Word] = field(default_factory=list)
    reads: list[_Word] | None = None  # most commands have none, and there can be a million commands
    writes: list[_Word] | None = None
    document: _Word | None = None  # <<EOF
    source: _Command | None = None  # the command before the `|`
    is_group: bool = False
    is_behind: bool = False  # it follows a `)`, as in `(a; b) > x`
    is_first: bool = False
    then: str = ""  # what stands behind it, such as `&&`
    is_pattern: bool = False  # a) in `case x in a) ...`
    is_case: bool = False
    is_done: bool = False  # it ends with `}` or `]]`
    is_late: bool = False  # something was redirected already
    is_both: bool = False  # &> x
    is_cut: bool = False  # from here on, the text cannot be followed
    is_unfinished: bool = False  # ... because it ends too early
    is_inside: bool = False  # in { }, ( ), `if`, a loop or `case`
    level: int = 0  # how many brackets are open around it, and the last of them
    group: _Group | None = None
    goes_to: str = ""  # env >&5
    is_called: bool = False  # & $x in PowerShell
    are_several: bool = False  # it only stands for several in brackets, as in `(a; b) | c`
    of: _Command | None = None  # the one that stands there, when values were put in for its variables


@dataclass(eq=False, slots=True)
class _Program:
    """What a command starts, without what stands before it."""

    word: _Word | None = None
    name: str = ""
    args: list[_Word] = field(default_factory=list)
    is_unseen: bool = False
    is_elsewhere: bool = False
    on: list[_Word] | None = None
    manager: tuple[str, list[_Word]] | None = None  # `bun` in `bun run node x.js`


@dataclass(frozen=True, slots=True)
class _Entry:
    """The names in package.json of what `npm run build` starts, its folder, and the words that npm hands on."""

    names: tuple[str, ...]
    folder: str
    handed_on: str = ""
    is_bun: bool = False


@dataclass(eq=False, slots=True)
class _Script:
    """`paths` are the places where it may lie, `line` is the one that starts it. One that `is_maybe` a script only
    counts where there is such a file, and with `THERE` only if nothing changes it. `is_caught`: what it shows goes to
    another program, a file or a variable."""

    kind: str | None = None
    paths: list[str] | None = None
    text: str | None = None
    is_unseen: bool = False
    is_maybe: bool | str = False
    is_changed: bool = False
    is_new: bool = False
    is_library: bool = False
    is_caught: bool = False
    is_inline: bool = False  # it stands in the command itself, and only what it imports is looked into
    entry: _Entry | None = None
    line: _Started | None = None


@dataclass(eq=False, slots=True)
class _Started:
    folders: list[str]
    is_too_much: bool
    brings_files: bool
    waits: str | None  # the program that gets its commands from outside: `sh`, `python3 -`, `psql shop`
    changes: list[str]
    scripts: list[_Script]


# What a variable can hold, as texts, or None where that is not known. The number says how many others led there.
_ValuesOf = Callable[[str, int], "list[str] | None"]


@dataclass(eq=False, slots=True)
class _Line:
    """A line of shell that has been read, what its variables hold, and what it starts."""

    readings: list[list[_Command]]
    variables: _ValuesOf | None = None
    started: dict[tuple[Any, ...], _Started] = field(default_factory=dict)


@dataclass(eq=False, slots=True)
class _Shared:
    """What all scripts of one command have in common: how many letters may still be put in for variables, the variables
    that are handed over, and whether the script that is looked into shows all variables on the screen."""

    left: int = MAX_FILLED
    passed_on: set[str] = field(default_factory=set)
    shows_all: bool = False


@dataclass(eq=False, slots=True)
class _Lines:
    """The lines of one script, or of the command itself. `read` holds what has been read and what it starts:
    `flock lock bash -c '...'` leads to the same line twice. In a script, `variables` also says what they hold. In the
    command itself they stay variables, and somebody is asked about a script behind one."""

    shared: _Shared
    passed_on: frozenset[str] = frozenset()
    is_caught: bool = False
    can_be_called: bool = False
    is_loaded: bool = False  # another file imports it
    is_powershell: bool = False
    variables: _ValuesOf | None = None
    read: dict[str, _Line] = field(default_factory=dict)


# Runs on another computer or in a container.
THERE = "there"
SSH_TAKES_A_VALUE = _pattern(r"^-[A-Za-z0-9]*[BbcDEeFIiJLlmOoPpQRSWw]$")


def _starts_there(what: _Program) -> bool:
    """`docker rm` is about a container."""
    if what.name not in PASS_ON_ELSEWHERE:
        return False
    return what.name == "ssh" or any(word.text in ("exec", "run", "ssh") for word in what.args)


def _program_at(args: list[_Word], is_program: Callable[[str], bool], is_there: bool) -> int | None:
    """Where the program stands. What runs there may be called like it: `docker run python python x.py`,
    `kubectl exec node -- node x.js`."""
    at = next((at for at, word in enumerate(args) if is_program(word.text)), None)
    while is_there and at is not None:
        following = at + (2 if at + 1 < len(args) and args[at + 1].text == "--" else 1)
        if following >= len(args) or not is_program(args[following].text):
            break
        at = following
    return at


IS_NOT_ON_DISK = _pattern(r"^(?:https?:|/(?:dev|proc)/)", "i")
HAS_ENDING = _pattern(r"\.\w+$")
HAS_BLANKS = _pattern(r"\s")
SETS_A_VARIABLE = _pattern(r"^(\w+)=(.+)$", "s")
COMES_WITH_THE_SYSTEM = _pattern(r"^/(?:usr|lib|opt/homebrew)/")
LOADS_A_FILE = _pattern(
    r"""(?:^|\s)(?:-r|--(?:require|import|loader|experimental-loader))[=\s]*([./~][^\s"']*)"""
)
IS_A_CHOICE = _pattern(r"^\{[^}]*,")
NAMES_AN_ALIAS = _pattern(r"^[^=\s]*=")
NAMES_AN_OPTION = _pattern(r"^[\w.-]+=!?")


def _started_by(text: str, folders: list[str], lines: _Lines, is_strict: bool = True, depth: int = 0) -> _Started:
    """`text`: a line of shell. The folders are those it may be in, because a `cd` can also fail or be skipped. It
    `is_strict` for the command itself: what cannot be seen is reported there, while a script is full of it."""
    line = _read_once(text, lines)
    same = (depth, *folders)
    if same not in line.started:
        line.started[same] = _together(
            [_started_in(commands, folders, is_strict, depth, lines) for commands in line.readings]
        )
    return line.started[same]


def _read_once(text: str, lines: _Lines) -> _Line:
    if text in lines.read:
        return lines.read[text]
    readings, variables = _readings_of(text, lines.is_powershell), None
    if lines.variables:
        values = [_variables_of(_given_in(commands), lines, lines.variables) for commands in readings]
        readings = [
            [one for command in commands for one in _filled_in(command, values_of, lines.shared)]
            for commands, values_of in zip(readings, values)
        ]
        variables = values[0]
    lines.read[text] = _Line(readings, variables)
    return lines.read[text]


def _together(found: list[_Started]) -> _Started:
    """What one of the shells starts counts."""
    if len(found) == 1:
        return found[0]
    return _Started(
        folders=_once(folder for one in found for folder in one.folders),
        is_too_much=any(one.is_too_much for one in found),
        brings_files=any(one.brings_files for one in found),
        waits=next((one.waits for one in found if one.waits), None),
        changes=[path for one in found for path in one.changes],
        scripts=[script for one in found for script in one.scripts],
    )


def _started_in(found: list[_Command], folders: list[str], is_strict: bool, depth: int, lines: _Lines) -> _Started:
    commands = [(command, _program_of(command.words)) for command in found if not command.is_pattern]
    where, is_known = _folders_of(commands, folders, is_strict)
    scripts: list[_Script] = []
    codes: list[str] = []
    everything, own_paths, texts = _changes_of(commands, where, is_strict)
    # Which line changes a file, or True for the command itself and for several lines. One that runs what it has written
    # has looked at that already.
    changed: dict[str, _Started | bool] = dict.fromkeys(own_paths, True)
    bringers: set[_Started | bool] = {True} if everything else set()
    waits: str | None = None
    is_fed_with_sql = is_too_much = False
    is_caught = _what_is_caught(found)
    now = _Command()  # the command that is looked at

    def file(word: _Word, kind: str | None = None) -> _Script:
        path = word.text
        if word.is_open or _is_on_the_network(path) or IS_NOT_ON_DISK.match(path):
            return _Script(is_unseen=True)
        if not is_known and not _is_absolute(path):
            return _Script(is_unseen=True)
        names = [path, f"{path}.js"] if kind == "node" and not HAS_ENDING.search(path) else [path]
        return _Script(kind, [place for name in names for place in _paths_in(where, name)])

    def add(script: _Script, is_maybe: bool | str = False) -> None:
        nonlocal is_too_much
        if len(scripts) >= MAX_STARTS:
            is_too_much = True
        elif not is_maybe or (script.paths is not None and not any(map(INSTALLED.match, script.paths))):
            scripts.append(replace(script, is_maybe=is_maybe, is_caught=script.is_caught or is_caught(now)))

    def inside(line: str, is_maybe: bool | str = False, feed: Callable[[str], None] | None = None) -> None:
        """`feed` gives what the command reads to the program that waits for it: `ssh host 'bash -s' < x.sh`."""
        nonlocal is_too_much
        if depth >= MAX_NESTED:
            add(_Script(is_unseen=True))
            return
        inner = _started_by(line, where, lines, is_strict, depth + 1)
        for script in inner.scripts:
            add(replace(script, line=inner), is_maybe or script.is_maybe)
        if inner.waits and feed:
            feed(inner.waits)
        is_too_much = is_too_much or inner.is_too_much
        if is_maybe:
            return
        if inner.brings_files:
            bringers.add(inner)
        for path in inner.changes:
            changed[path] = True if path in changed else inner

    def add_put_in(word: _Word, kind: str, is_maybe: bool | str) -> bool:
        """`bash -c "$(cat x.sh)"`, `ssh host "$(< x.sh)"`: this file is read here, wherever it runs. False where
        something else is put in."""
        files = _files_put_in(word)
        for one in files:
            add(file(one, kind), is_maybe)
        return bool(files)

    def add_imports_of(code: str, kind: str) -> None:
        places = [os.path.join(folder, "code") for folder in where]
        add(_Script(kind, places, text=code, is_inline=True), True)

    def look_into_inline(code: str, is_open: bool, kind: str) -> None:
        """`-c '...'` stands in the command and is sent with it, so Enforra reads it there. Here it is about the files
        that it runs."""
        if is_strict and is_open and IS_PUT_IN.search(code):
            add(_Script(is_unseen=True))  # python3 -c "$(cat x.py)"
        codes.append(code)
        if kind in ("python", "node"):
            add_imports_of(code, kind)
        for line in _lines_in(code, kind):
            inside(line, True)

    def look_at_module(module: _Word, rest: list[_Word], is_maybe: bool | str, turn: int = 0) -> None:
        sources = _sources_of(module.text, rest)  # python3 -m papermill x.ipynb
        for source, _, is_another in sources:
            add(file(source), is_maybe or is_another)
        if sources:
            return
        is_runner = RUNS_PYTHON.match(module.text.lower()) is not None
        if is_runner:
            plain = [word for word in rest if not word.text.startswith("-")]
            script = next((word for word in plain if word.text.lower().endswith((".py", ".pyw"))), None)
            script = script or next((word for word in plain if word.is_open), None)
            if script:
                add(file(script, "python"), is_maybe)
                return
            following = next((at for at, word in enumerate(rest, 1) if word.text == "-m"), len(rest))
            if following < len(rest):  # python3 -m coverage run -m tools.clean
                if turn < MAX_NESTED:
                    look_at_module(rest[following], rest[following + 1 :], is_maybe, turn + 1)
                else:
                    add(_Script(is_unseen=True))
                return
        path = module.text.replace(".", "/")
        names = [one + end for one in (path, f"src/{path}") for end in (".py", "/__main__.py")]
        alone, *others = (file(replace(module, text=name), "python") for name in names)
        if alone.is_unseen:
            add(alone, is_maybe)
            return
        is_new = not is_runner and path.split("/")[0] not in INSTALLED_MODULES
        places = [place for one in (alone, *others) for place in one.paths or ()]
        add(replace(alone, paths=places, is_new=is_new), True)
        add_imports_of(f"import {module.text}", "python")  # tools/__init__.py runs before tools/clean.py

    def look_at_setting(word: _Word) -> None:
        """BASH_ENV=x.sh, NODE_OPTIONS='--require ./x.js', PAGER='sh x.sh': the program that comes then starts it."""
        found = SETS_A_VARIABLE.match(word.text)
        if not found:
            return
        name, value = found.groups()
        if name in ("BASH_ENV", "PYTHONSTARTUP", "LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES"):
            if not COMES_WITH_THE_SYSTEM.match(value):
                kind = {"BASH_ENV": "shell", "PYTHONSTARTUP": "python"}.get(name)
                add(file(_Word(value, word.is_open), kind))
        elif name in ("NODE_OPTIONS", "RUBYOPT", "PERL5OPT"):
            for path in LOADS_A_FILE.findall(value):
                add(file(_Word(path, word.is_open), "node"))
        elif HAS_BLANKS.search(value):
            inside(value, True)

    def look(command: _Command, what: _Program, is_maybe: bool | str = False, turn: int = 0) -> None:
        nonlocal waits, is_fed_with_sql
        program, name, args = what.word, what.name, what.args
        # `$RUN x.py`: nobody can see what it starts.
        if what.is_unseen or (is_strict and program and program.is_open):
            add(_Script(is_unseen=True), is_maybe)
            return
        if program is None:
            return
        is_path = "/" in program.text or "\\" in program.text
        if what.is_elsewhere and (is_path or _is_starter(name) or name in ("eval", "source", ".")):
            add(_Script(is_unseen=True), is_maybe)
            return
        if turn > MAX_NESTED:
            add(_Script(is_unseen=True))
            return
        if HAS_BLANKS.search(program.text):
            inside(program.text, True)  # awk 'BEGIN { system("bash x.sh") }'
            return
        if name in ("alias", "hash"):  # alias go=./x.sh
            for word in args:
                inside(NAMES_AN_ALIAS.sub("", word.text, count=1), True)
            return
        if name in ("eval", "iex", "invoke-expression"):
            if not args and name != "eval":
                add(_Script(is_unseen=True), is_maybe)
            elif all(map(_sets_up, args)):
                return
            elif len(args) != 1 or not add_put_in(args[0], "other" if lines.is_powershell else "shell", is_maybe):
                inside(" ".join(word.text for word in args), is_maybe)
            return
        if name in ("source", ".") and args and not program.is_filled:
            home = os.path.expanduser("~") + "/"
            path = args[0].text[len(home) :] if args[0].text.startswith(home) else ""
            if args[0].is_open or not STARTS_WITH.match(path):
                library = file(args[0], "other" if lines.is_powershell else "shell")
                add(replace(library, is_library=args[0].is_filled), is_maybe)
            return
        if name == "find":
            for part in _run_by_find(args):
                look(command, _program_in(part, what), is_maybe, turn + 1)
            return
        is_fed = bool(command.reads) or command.source is not None

        def feed(other: str) -> None:
            if is_fed:
                look(command, replace(what, word=_Word(other), name=other, args=[]), is_maybe, turn + 1)

        # `bun run node x.js` starts the line "node" of package.json, if there is one, and node otherwise.
        for manager, given in ((name, args), what.manager or ("", [])):
            entry = _line_of_a_package(manager, given)
            if entry:
                places = _paths_in(_paths_in(where, entry.folder), "package.json")
                add(_Script("shell", places, entry=entry), is_maybe or True)
        runner = _runner_of(name)
        if runner:
            for run in _what_runs(runner, command, what):
                if run.given and add_put_in(run.given, runner.kind, is_maybe is True):
                    continue
                if run.line is not None:
                    inside(run.line, is_maybe, feed)
                elif run.code is not None:
                    look_into_inline(run.code, run.is_open, runner.kind)
                elif run.module:
                    look_at_module(run.module, run.rest, is_maybe)
                elif run.is_waiting:
                    waits = name
                    if command.source:
                        add(_Script(is_unseen=True), is_maybe)  # cat | sh
                else:
                    add(file(run.word, runner.kind) if run.word else _Script(is_unseen=True), is_maybe)
            return
        if RUNS_PYTHON.match(name):
            look_at_module(program, args, is_maybe)
            return
        sources = _sources_of(name, args, command.reads, command.source)
        for source, kind, is_another in sources:
            add(file(source, kind), is_maybe or is_another)
        if RUNS_A_SOURCE.get(name) is IS_SQL:
            document = command.document
            for line in _lines_in(document.text, "sql") if document else ():
                inside(line, True)  # \i x.sql
            is_put_in = (document and document.is_open) or any(word.by is not None for word in args)
            if not sources and (is_fed or is_put_in):
                is_fed_with_sql = True  # psql -c "$(cat x.sql)"
            elif not sources and waits is None:
                waits = name
        if is_path:
            if not INSTALLED.match(program.text):
                add(file(program), is_maybe)
                return
        elif sources:
            return
        elif IS_SCRIPT.search(program.text):
            add(file(program), True)  # found by its name
        is_printed_into = name == "printf" and bool(args) and args[0].text == "-v"  # printf -v 'x[$(a)]' runs a
        is_there = _starts_there(what)
        if (name in ONLY_TEXT and not is_printed_into) or (name in PASS_ON_ELSEWHERE and not is_there):
            return

        # Another program may start one of its arguments: `tar --checkpoint-action=exec='sh x.sh'`.
        is_passed_on = name in PASS_ON
        maybe = THERE if is_there else is_maybe or not is_passed_on

        def is_program(given: str) -> bool:
            if is_there and given == "exec":
                return False  # docker exec
            program = _name_of(given)
            return _is_starter(program) or ((is_there or is_passed_on) and program in RUNS_A_SOURCE)

        at = _program_at(args, is_program, is_there)
        others: list[_Word] = []
        if name == "ssh":  # `ssh -p 22 host "$(cat x.sh)"`
            options = [False, *(SSH_TAKES_A_VALUE.match(word.text) is not None for word in args)]
            others = [word for takes, word in zip(options, args) if not takes and not word.text.startswith("-")]
        remote = others[1] if len(others) > 1 else None
        if at is not None:
            inner = _program_in(args[at:], what)
            if is_there and is_fed and _is_waiting(inner):
                feed(inner.name)  # `docker exec -i web sh < x.sh`: this file lies here
            else:
                look(command, inner, maybe, turn + 1)
        elif others and not remote and is_fed:
            feed("sh")
        if remote and remote.text == PUT_IN and not add_put_in(remote, "shell", is_maybe):
            add(_Script(is_unseen=True), is_maybe)
        before = ""
        for index, word in enumerate(args):
            given = word.text
            option, before = before, given
            if name in TAKES_A_MESSAGE and (IS_A_MESSAGE.match(option) or IS_A_MESSAGE.match(given.split("=")[0])):
                continue
            if is_passed_on and (option in ("-c", "--command") or (name == "trap" and index == 0)):
                inside(given, is_maybe, feed)
            elif HAS_BLANKS.search(given) or (word.is_quoted and IS_A_CHOICE.match(given)):
                inside(NAMES_AN_OPTION.sub("", given, count=1), maybe, feed if is_there else None)
            elif is_passed_on and not given.startswith("-") and not INSTALLED.match(given):
                if "/" in given or "\\" in given or IS_SCRIPT.search(given):
                    add(file(word), True)

    start_nothing: set[int] = set()  # `x=(a) y=(b) z=(c)` has the same words in all of its commands
    for command, what in commands:
        now = command
        lines.shared.passed_on.update(_passed_on_by(command, what))
        for word in command.words:
            if "=" in word.text and id(word) not in start_nothing:
                count = len(scripts)
                look_at_setting(word)
                if len(scripts) == count:
                    start_nothing.add(id(word))
        look(command, what)
    # `(true; sh) < x.sh`: the program in there gets its commands from outside.
    if waits and any(_feeds_several(command, what) for command, what in commands):
        if not _runner_of(waits):
            is_fed_with_sql = True
        elif is_strict:
            add(_Script(is_unseen=True))
    # `{ echo "BEGIN;"; cat x.sql; } | psql shop`: it gets the files with SQL that stand somewhere in this line.
    if is_fed_with_sql:
        for command, what in commands:
            for source, *_ in _sources_of("psql", what.args, command.reads):
                if IS_SQL.search(source.text):
                    add(file(source), True)

    if is_too_much and is_strict:
        scripts.append(_Script(is_unseen=True))
    writing = [code for code in codes if WRITES_FILES.search(code)] if is_strict else []
    lengths = set(map(len, changed))

    def is_changed(script: _Script) -> bool:
        line = script.line
        if not script.is_library and not script.entry and len(bringers) > (line in bringers):
            return True
        return any(
            any(changed.get(one, line) is not line for one in _with_folders(path.lower(), lengths))
            or any(os.path.basename(path) in code for code in writing)
            for path in script.paths or ()
        )

    def with_changes(script: _Script) -> _Script:
        if script.paths is None or script.is_inline:
            return script
        written = next((texts[path.lower()] for path in script.paths if path.lower() in texts), None)
        if is_changed(script) or (written and written.is_open and IS_PUT_IN.search(written.text)):
            is_maybe = bool(script.is_maybe) and not (script.is_new and bool(bringers))
            return replace(script, is_unseen=True, is_changed=True, is_maybe=is_maybe)
        return replace(script, text=written.text) if written else script

    return _Started(
        folders=where,
        is_too_much=is_too_much,
        brings_files=bool(bringers),
        waits=waits,
        changes=[*changed, *texts],
        scripts=[with_changes(script) for script in scripts],
    )


def _files_put_in(word: _Word) -> list[_Word]:
    """The files whose text is put in there: `$(cat x.sh)`, `$(< x.sh)`. Nothing if there is more to it."""
    if word.text != PUT_IN or not word.by or len(word.by) != 1:
        return []
    what = _program_of(word.by[0].words)
    if what.word and what.name != "cat":
        return []
    return [*(one for one in what.args if not one.text.startswith("-")), *(word.by[0].reads or ())]


# `npm run build` starts a line of package.json, together with those that npm runs before and after it.
MANAGES_PACKAGES = _words("npm pnpm yarn bun")
IN_A_FOLDER = _pattern(r"^(?:-C|--(?:prefix|dir|cwd))(?:=([\s\S]*))?$")
# `pnpm --filter shop build`: nobody can tell here where that package lies.
OF_OTHER_PACKAGES = _pattern(r"^(?:-[rwF]|-ws|--(?:recursive|workspaces?|filter))(?:=|$)")
# Options of a package manager that take the next word.
TAKES_A_WORD = _pattern(
    r"^(?:-[CF]|--(?:prefix|dir|cwd|filter|workspace|loglevel|reporter|registry|config|userconfig|env-file|cache"
    r"|cache-folder|store-dir|modules-folder|mutex|network-timeout|network-concurrency|workspace-concurrency))$"
)
# What npm knows and may start something.
ORDERS_OF_NPM = _words("run run-script exec x t tst test start stop restart i ci install clean-install")
SHORT_FOR = {"t": "test", "tst": "test", "i": "install", "ci": "install", "clean-install": "install"}
RUN_BY_NPM = _words("test start stop restart")
HAS_A_PATH = _pattern(r"[./\\]")
IS_A_SLASH = _pattern(r"[/\\]")


def _line_of_a_package(manager: str, args: list[_Word]) -> _Entry | None:
    """`npm run build`, `pnpm -C app build`, `npm ci`"""
    if manager not in MANAGES_PACKAGES:
        return None
    is_npm, is_bun = manager == "npm", manager == "bun"
    folder: _Word | None = _Word(".")
    is_run = is_end = False
    name = None
    words = []  # behind the name
    at = 0
    while at < len(args):
        word, text = args[at], args[at].text
        at += 1
        # npm takes its options wherever they stand: `npm run build --prefix app`. The others hand them on behind the
        # name.
        is_option = name is None or (is_npm and not is_end)
        option = IN_A_FOLDER.match(text) if is_option else None
        if is_option and OF_OTHER_PACKAGES.match(text):
            return None
        if option:
            folder = replace(word, text=option[1]) if option[1] is not None else args[at] if at < len(args) else None
            at += option[1] is None
            if not folder or folder.is_open or _is_on_the_network(folder.text):
                return None
        elif text == "--":
            is_end = True
        elif is_option and _takes_the_next(manager, args, at - 1, is_run or name is not None):
            at += 1
        elif name is not None:
            words.append(word)
        elif not is_run and text in ("run", "run-script"):
            is_run = True
        elif not text.startswith("-"):
            name = text if is_run else SHORT_FOR.get(text, text)
    if name is None and manager == "yarn" and not is_run:
        name = "install"
    if name is None or (is_bun and HAS_A_PATH.search(name)):  # bun x.ts
        return None
    place = folder.text if folder else "."
    if is_run or name != "install":
        if not is_run and is_npm and name not in RUN_BY_NPM:
            return None
        quoted = (f'"{one.text}"' if one.is_open else _quoted(one.text) for one in words)
        return _Entry((name,), place, "".join(f" {one}" for one in quoted), is_bun)
    if any(not one.text.startswith("-") for one in words):
        return None  # npm install lodash
    return _Entry(("install", "prepare"), place, is_bun=is_bun)


def _takes_the_next(manager: str, args: list[_Word], at: int, is_behind_the_order: bool = False) -> bool:
    """Whether the next word belongs to this option. npm sees it like that for all options that it does not know:
    `npm --a b run build`."""
    text = args[at].text
    if TAKES_A_WORD.match(text):
        return True
    following = args[at + 1].text if at + 1 < len(args) else "-"
    is_unknown = manager == "npm" and not is_behind_the_order and text.startswith("-") and "=" not in text
    return is_unknown and not following.startswith("-") and following not in ORDERS_OF_NPM


def _quoted(text: str) -> str:
    return "'" + text.replace("'", "'\\''") + "'"


def _lines_of_packages(paths: list[str], entry: _Entry, text: str | None) -> list[_File]:
    """These lines, from the next package.json. `text` is there when the command itself writes that file."""
    lines = []
    first = entry.names[0]
    for path in paths:
        file = _File(path, text=text) if text is not None else _next_package(os.path.dirname(path))
        if not file:
            continue
        scripts = None if file.text is None else _scripts_in(file.text)
        if scripts is None:
            # Nobody can say here what it starts. The others stop at a mistake in it, but bun reads one with comments.
            if file.text is None or entry.is_bun:
                lines.append(replace(file, text=None, state=file.state if file.text is None else file.text))
            continue
        # Without a line of their own, `npm start` runs server.js, and `npm restart` runs the lines for stop and start.
        if first == "start":
            scripts.setdefault("start", "node server.js")
        names = ("restart", "stop", "start") if first == "restart" and first not in scripts else entry.names
        every = [f"{way}{name}" for name in names for way in ("pre", "", "post")]
        found = [scripts[name] + (entry.handed_on if name == first else "") for name in every if name in scripts]
        if found:
            name = f"package.json {IS_A_SLASH.sub(' ', first)}"
            lines.append(_File(os.path.join(os.path.dirname(file.path), name), text="\n".join(found)))
    return lines


def _next_package(folder: str) -> _File | None:
    for _ in range(MAX_UPWARDS):
        if files := _files_at([os.path.join(folder, "package.json")]):
            return files[0]
        if os.path.dirname(folder) == folder:
            break
        folder = os.path.dirname(folder)
    return None


def _scripts_in(text: str) -> dict[str, str] | None:
    """None when it cannot be read."""
    try:
        found = json.loads(text.removeprefix("\ufeff"))
    except ValueError:
        return None
    scripts = found.get("scripts") if isinstance(found, dict) else None
    entries = scripts.items() if isinstance(scripts, dict) else ()
    return {name: line for name, line in entries if isinstance(line, str)}


def _sets_up(word: _Word) -> bool:
    """`eval "$(ssh-agent -s)"`"""
    if word.text != PUT_IN or not word.by:
        return False
    return all(command.words and _name_of(command.words[0].text) in SETS_UP for command in word.by)


def _feeds_several(command: _Command, what: _Program) -> bool:
    """What is read goes to several commands: `( ... ) < x.sh`, `cat x.sh | { ...; }`, `exec < x.sh`."""
    first = command.words[0].text if command.words else None
    if command.source:
        return command.is_group or first in BEFORE_A_COMMAND or first == "for"
    if not command.reads and not command.document:
        return False
    return first is None or first in ("}", "done", "fi", "esac") or (what.name == "exec" and not what.args)


def _paths_in(folders: list[str], path: str) -> list[str]:
    if path == "":
        return []
    if _is_absolute(path):
        return [_resolve(_windows_path(path))]
    return [_resolve(folder, path) for folder in folders]


def _resolve(*parts: str) -> str:
    path = os.path.abspath(os.path.join(*parts))
    return "/" + path.lstrip("/") if path.startswith("//") else path


def _is_on_the_network(path: str) -> bool:
    r"""\\server\share. On Windows, only looking there already tells that server who is asking, before anybody has
    allowed the call."""
    return path[:1] in ("/", "\\") and path[1:2] in ("/", "\\")


def _is_absolute(path: str) -> bool:
    return re.match(r"/|[A-Za-z]:[/\\]", path) is not None


def _windows_path(path: str) -> str:
    r"""Git Bash writes C:\Users as /c/Users."""
    return re.sub(r"\A/([A-Za-z])/", r"\1:/", path) if os.name == "nt" else path


def _with_folders(path: str, lengths: set[int]) -> Iterable[str]:
    """The path and all folders that it is in: `mv new scripts` changes scripts/x.sh too. Only those that are as long as
    one of the changed ones, because a path can have half a million folders."""
    root = path.find(os.sep)
    at = len(path)
    while at > root:
        if at in lengths:
            yield path[:at]
        at = path.rfind(os.sep, 0, at)
    if root + 1 in lengths:
        yield path[: root + 1]


def _folders_of(
    commands: list[tuple[_Command, _Program]], start: list[str], is_strict: bool
) -> tuple[list[str], bool]:
    folders, is_known = start, True
    for command, what in commands:
        if what.name not in ("cd", "pushd", "set-location"):
            continue
        to = next((word for word in what.args if not re.match(r"-[LPe@]+\Z", word.text)), None)
        to = to or _Word(os.path.expanduser("~"))
        if to.is_open or to.text == "-" or _is_on_the_network(to.text) or len(folders) > MAX_FOLDERS:
            # A script goes to its own folder with `cd "$(dirname "$0")"`, and that one is known.
            is_known = is_known and not is_strict
            continue
        there = [_resolve(folder, _windows_path(to.text)) for folder in folders]
        # `cd app && python3 x.py`: what follows a `cd` at the beginning is there, or does not run.
        folders = there if command.is_first and command.then == "&&" else _once([*folders, *there])
    return folders, is_known


IS_AN_OPTION = _pattern(r"^(?:[-+]|[0-9.]+[smhd]?$)")
HOLDS_THE_COMMAND = _pattern(r"^-(?:[a-z0]*S|-split-string)")
GOES_ELSEWHERE = _pattern(r"^-(?:[a-z0]*C|-chdir)")
IS_ONLY_LETTERS = _pattern(r"^-[A-Za-z]+$")
IS_A_PLACE = _pattern(r"^\.{0,2}/")
NAMES_A_PLACE = _pattern(r"(?:^| )-I ?(\S+)")


def _program_of(words: list[_Word], turn: int = 0) -> _Program:
    """Takes away what stands before the program: `if`, `PORT=80`, `sudo -u jane`, `timeout 60`, `uv run`."""
    start = 0
    for word in words:
        if word.is_value is None:
            word.is_value = "=" in word.text and IS_A_VALUE.match(word.text) is not None
        if not word.is_value and word.text not in BEFORE_A_COMMAND:
            break
        start += 1
    else:
        return _Program()
    if turn >= MAX_STARTERS:
        return _Program(is_unseen=True)  # nobody writes that many
    program, args = words[start], words[start + 1 :]
    name = _name_of(program.text)
    what = _Program(program, name, args)
    if name in PACKAGE_RUNNERS:
        begin = _start_of_the_program(name, args)
        if begin is None:
            return what
        first = next((at for at in range(begin, len(args)) if not args[at].text.startswith("-")), None)
        found = next((at for at in range(begin, len(args)) if _is_run(args[at].text, at == first)), None)
        if found is None:
            return what
        if args[found].text.endswith(".py"):
            inner = _Program(_Word("python3"), "python3", args[found:])
        else:
            inner = _program_of(args[found:], turn + 1)
        return replace(inner, manager=(name, args)) if name in MANAGES_PACKAGES and name != "npm" else inner
    takes_values = STARTERS.get(name)
    if takes_values is None:
        return what
    at = 0
    is_elsewhere = False
    while at < len(args) and IS_AN_OPTION.match(args[at].text):
        given = args[at].text
        if name == "env" and HOLDS_THE_COMMAND.match(given):
            return _Program(is_unseen=True)  # env -S 'python3 x.py'
        if name == "env" and GOES_ELSEWHERE.match(given):
            is_elsewhere = True  # env -C folder python3 x.py
        at += 2 if IS_ONLY_LETTERS.match(given) and given[-1] in takes_values else 1
    if at >= len(args):
        return what
    rest = args[at:]
    if name == "xargs":
        found_mark = NAMES_A_PLACE.search(" ".join(word.text for word in args[:at]))
        mark = found_mark[1] if found_mark else "{}"  # xargs -I % rm %
        is_placed = any(mark in word.text for word in rest)
        rest = [_takes_what_comes(word, mark) for word in rest] if is_placed else [*rest, WHAT_COMES]
    what = _program_of(rest, turn + 1)
    what.is_elsewhere = what.is_elsewhere or is_elsewhere
    what.on = [WHAT_COMES] if name == "xargs" else what.on
    return what


def _start_of_the_program(name: str, args: list[_Word]) -> int | None:
    """Where to look for the program that `uv run`, `npx`, `npm exec` or `pnpm tsx` starts. None: it starts none."""
    if name in ("npx", "bunx", "uvx"):
        return 0
    if name not in MANAGES_PACKAGES:
        return next((at + 1 for at, word in enumerate(args) if word.text in ("run", "exec")), None)

    def next_word(at: int) -> int | None:
        while at < len(args) and args[at].text.startswith("-"):
            at += 2 if _takes_the_next(name, args, at) else 1
        return at if at < len(args) else None

    at = next_word(0)
    if at is None:
        return None
    order = args[at].text
    if order in ("exec", "dlx") or (order == "x" and name in ("npm", "bun")):
        return at + 1
    if order in ("run", "run-script"):
        # `npm run node` starts the line "node" of package.json, and whatever stands behind it is for that line. Only
        # yarn and bun know programs there, too.
        first = next_word(at + 1) if name in ("yarn", "bun") else None
        return first if first is not None and _runner_of(_name_of(args[first].text)) else None
    return at if _runner_of(_name_of(order)) else None  # pnpm tsx x.ts


def _is_run(text: str, is_first: bool) -> bool:
    if text.endswith(".py") or _runner_of(_name_of(text)):
        return True
    return is_first and (IS_A_PLACE.match(text) or IS_SCRIPT.search(text)) is not None


def _program_in(words: list[_Word], outer: _Program) -> _Program:
    """The program in a part of another command. Without one, it is the outer program again, with nothing after it."""
    what = _program_of(words)
    if what.word is None:
        what.word, what.name = outer.word, outer.name
    what.is_elsewhere = what.is_elsewhere or outer.is_elsewhere
    return what


# What `xargs` and `find` put in for `{}`.
WHAT_COMES = _Word(PUT_IN, is_open=True)


def _takes_what_comes(word: _Word, mark: str = "{}") -> _Word:
    return replace(word, text=word.text.replace(mark, "{}"), is_open=True) if mark in word.text else word


def _with_name(word: _Word, name: str, is_filled: bool) -> _Word:
    if "{}" not in word.text:
        return word
    return replace(word, text=word.text.replace("{}", name), is_filled=word.is_filled or is_filled)


def _run_by_find(args: list[_Word]) -> list[list[_Word]]:
    r"""`find . -exec a {} \; -exec b {} +`"""
    parts: list[list[_Word]] = []
    part: list[_Word] | None = None
    for word in args:
        if part is not None and word.text in (";", "+"):
            part = None
        elif part is not None:
            part.append(_takes_what_comes(word))
        elif word.text in ("-exec", "-execdir", "-ok", "-okdir"):
            part = []
            parts.append(part)
    return parts


def _found_by(args: list[_Word]) -> list[_Word]:
    """`find . -name "*.pyc"` is about those files, `find old` and `find . ! -name "*.pyc"` about that folder, and
    `find ~/.aws -name credentials` about both."""
    texts = [word.text for word in args]
    names = [
        word
        for at, word in enumerate(args)
        if at > 0 and texts[at - 1] in ("-name", "-iname") and (at == 1 or texts[at - 2] not in ("!", "-not"))
    ]
    end = next((at for at, one in enumerate(texts) if one[:1] in ("-", "(", "!")), len(args))
    folders = args[: max(end, 1)]  # `find -delete` has none, and that deletes as well
    folder = next((word for word in folders if IS_KEY_FOLDER.search(word.text)), None)
    if folder:
        path = folder.text.removesuffix("/")
        return [replace(folder, text=f"{path}/{word.text}") for word in names] or [replace(folder, is_folder=True)]
    if "!" in texts or "-not" in texts:
        return [*folders, *(word for word in names if IS_KEY_FILE.search(word.text))]
    return names or folders


def _names_from(what: _Program) -> list[_Word]:
    r"""The files that a command writes the names of: `find dist -type f`, `ls *.log`, `printf '%s\n' ~/.ssh/*`."""
    if what.name == "find":
        return _found_by(what.args)
    if what.name not in ("ls", "echo", "printf"):
        return []
    return [word for word in what.args if not word.text.startswith("-")]


HANDS_NAMES_ON = _words("ls uniq tr xargs cd true : exit")


def _keys_named_by(programs: list[_Program]) -> list[_Word]:
    """Those of them that hold keys: `ls ~/.ssh/* | grep -v pub | sort`, `find ~/.ssh || true`. After `| wc -l`, it is a
    number."""
    found: list[_Word] = []
    for what in programs:
        names = _names_from(what)
        if not names and not SHOWS.match(what.name) and what.name not in HANDS_NAMES_ON:
            return []
        found += names
    return [
        replace(word, text=f"{word.text.removesuffix('/')}/*", is_folder=False) if word.is_folder else word
        for word in found
        if word.is_folder or IS_KEY_FILE.search(word.text)
    ]


def _come_before(command: _Command) -> list[_Command]:
    """The commands whose output comes through a pipe, the next one first: `find ~/.ssh | sort | xargs cat`."""
    found: list[_Command] = []
    one = command.source
    while one and not one.are_several and len(found) < MAX_NESTED:
        found.append(one)
        one = one.source
    return found


def _put_into(command: _Command) -> list[_Command]:
    """The commands in `< <(find ~/.ssh)` and `<<< "$(find ~/.ssh)"`."""
    return [one for word in (*(command.reads or ()), command.document) if word for one in word.by or ()]


@dataclass(eq=False, slots=True)
class _Run:
    """What a program like `python3` runs: a file (`word`), a `line` of shell, a `module`, `code`, or something nobody
    can see. `given` is the word that holds the code."""

    word: _Word | None = None
    line: str | None = None
    code: str | None = None
    is_open: bool = False
    module: _Word | None = None
    rest: list[_Word] = field(default_factory=list)
    is_waiting: bool = False
    given: _Word | None = None


HAS_ITS_CODE = _pattern(r"^--\w+=(.*)$", "s")
RUNS_A_MODULE = _pattern(r"^-[bBdEiIOqsSuvx]*m(.*)$", "s")
IS_SWITCH = _pattern(r"^[-+].")
IS_MANAGE = _pattern(r"(?:^|/)manage\.py$")
HAS_CODED_LETTERS = _pattern(r"\\(?:[xuU][0-9a-fA-F]|0?[0-7]{2})")


def _what_runs(runner: _Runner, command: _Command, what: _Program) -> list[_Run]:
    kind, name, args = runner.kind, what.name, what.args
    runs: list[_Run] = []
    is_checked = False  # bash -n x.sh
    is_test = any(word.text == "--test" for word in args)
    at = -1
    while (at := at + 1) < len(args):
        word, after = args[at], args[at + 1] if at + 1 < len(args) else None
        text = word.text
        first = RUNS_FIRST.match(text) if kind != "python" else None
        if first:
            file = after if first[1] is None else replace(word, text=first[1])
            if file and (kind == "shell" or file.text.startswith((".", "/", "~"))):
                runs.append(_Run(word=file))
        if runner.code.match(text):
            if found := HAS_ITS_CODE.match(text):
                given: _Word | None = replace(word, text=found[1])
            elif kind == "python" and not text.endswith("c"):
                given = replace(word, text=text[text.index("c") + 1 :])
            elif kind == "shell" and "o" in text.lower():  # bash -ceuo pipefail '...'
                given = args[at + 2] if at + 2 < len(args) else None
            else:
                given = after
            return [*runs, replace(_as_given(kind, given or _Word()), given=given)]
        if runner.only_checks.match(text):
            is_checked = True
        if kind == "shell" and text.startswith("+"):
            is_checked = False
        module = RUNS_A_MODULE.match(text) if kind == "python" else None
        if module and module[1]:
            return [*runs, _Run(module=replace(word, text=module[1]), rest=args[at + 1 :])]  # -mpytest
        if module:
            return [*runs, _Run(module=after, rest=args[at + 2 :])] if after else runs
        if runner.value.match(text):
            at += 1
            continue
        if text in ("-", "/dev/stdin") or (kind == "shell" and text == "-s"):
            break
        if IS_SWITCH.match(text):
            continue
        if name in ("tsx", "deno", "bun", "pm2", "forever") and text in ("run", "watch", "start"):
            continue
        if name in ("deno", "bun") and not HAS_ENDING.search(text) and not word.is_open:
            return runs  # `bun install`, `deno test`
        if is_test and word.is_open:
            continue  # `node --test test/*.mjs` is a test run, like those of pytest or jest
        if is_checked:
            return runs
        runs.append(_Run(word=word))
        if kind == "python" and after and after.text == "shell" and IS_MANAGE.search(text):
            at += 1  # manage.py shell < x.py
            continue
        if not is_test:
            return runs
    if runs and is_test:
        return runs
    # No file: the program comes in from outside.
    if is_checked:
        return runs
    if command.document:
        return [*runs, _as_given(kind, command.document)]
    if command.reads:
        return [*runs, _Run(word=command.reads[-1])]
    source = command.source
    if not source:
        return [*runs, _Run(is_waiting=True)]
    given_by = _program_of(source.words)
    if given_by.name == "cat" and given_by.args:
        return [*runs, *(_Run(word=word) for word in given_by.args if not word.text.startswith("-"))]
    if given_by.name == "cat":  # it passes on what it gets
        if source.document:
            return [*runs, _as_given(kind, source.document)]
        if source.reads:
            return [*runs, _Run(word=source.reads[-1])]
        if not source.source:
            return [*runs, _Run(is_waiting=True)]
    if given_by.name in ("echo", "printf"):
        said = " ".join(word.text for word in given_by.args)
        if not HAS_CODED_LETTERS.search(said):  # '\x72m' is rm
            return [*runs, _as_given(kind, _Word(said, any(word.is_open for word in given_by.args)))]
    return [*runs, _Run()]


def _as_given(kind: str, given: _Word) -> _Run:
    return _Run(line=given.text) if kind == "shell" else _Run(code=given.text, is_open=given.is_open)


WRITES_IT = _pattern(r"^(?:--?o(?:utput)?=|[.\\]o)")
WRITES_THE_NEXT = _pattern(r"^--?o(?:utput)?$")
NAMES_THE_SOURCE = _pattern(
    r"^(?:-[\w-]+=|-[a-zA-Z]{0,20}?[fi](?=[^=]*\.\w+$)|(?:source|\\\.|\.read|\\ir?)\s+)"
)


IS_NAMED_AS_SQL = _pattern(r"^(?:--file=|(?:source|\\\.|\.read|\\ir?)\s+\S+$)")
IS_FILE_OPTION = _pattern(r"^-[a-zA-Z]*f$")


def _sources_of(
    name: str, args: list[_Word], reads: list[_Word] | None = None, source: _Command | None = None
) -> list[tuple[_Word, str | None, bool]]:
    """The files of a program in `RUNS_A_SOURCE`. Each comes with its kind, where only the program tells it, and with
    whether it is only maybe one."""
    program, own = name, args
    if name in PACKAGE_RUNNERS:  # npx wrangler d1 execute shop --file=x.sql
        at = next((at for at, word in enumerate(args[:4]) if word.text in RUNS_A_SOURCE), None)
        if at is not None:
            program, own = args[at].text, args[at + 1 :]
    pattern = RUNS_A_SOURCE.get(program)
    if pattern is None:
        return []
    converters = ("nbconvert", "jupyter-nbconvert")
    if program in converters or (own and own[0].text in converters):
        if not any(word.text == "--execute" for word in own):
            return []  # `jupyter nbconvert --to html x.ipynb` runs nothing
    given = _program_of(source.words) if source else _Program()
    is_sql = pattern is IS_SQL
    gets_sql = program in GETS_SQL and not _has_statement(own)
    found: list[tuple[_Word, str | None, bool]] = []
    before = last = ""
    for index, word in enumerate([*own, *(reads or ()), *(given.args if given.name == "cat" else ())]):
        option, last = last, word.text
        if WRITES_IT.match(word.text) or WRITES_THE_NEXT.match(option):
            continue  # psql -o x.sql writes it
        # --file=x.sql, psql -qfx.sql, mysql -e 'source x.sql;'
        text = NAMES_THE_SOURCE.sub("", word.text, count=1).removesuffix(";")
        plain = HAS_BLANKS.sub("_", text)
        is_named = option == "--file" or (program in NAMES_SQL and IS_FILE_OPTION.match(option) is not None)
        kind = None
        if is_sql and word.by is None and not text.startswith("-"):  # whatever the file is called
            if gets_sql if index >= len(own) else is_named or IS_NAMED_AS_SQL.match(word.text):
                kind = "sql"
        if kind or pattern.search(before + plain):
            found.append((replace(word, text=text), kind, bool(found) and not is_sql))  # go run main.go util.go
        elif text in ("-jar", "-m", "--module") or (found and not is_sql):
            break
        elif not word.text.startswith("-") and not option.startswith("-") and len(before) + len(plain) < 200:
            before += f"{plain} "
    return found


SETS_AN_OPTION = _pattern(r"^\w+=")


def _has_statement(args: list[_Word]) -> bool:
    """`psql -c "COPY orders FROM STDIN" < x.csv` reads data. `psql "host=db user=me" < dump` reads SQL."""
    return any(HAS_BLANKS.search(word.text) and not SETS_AN_OPTION.match(word.text) for word in args)


def _is_waiting(what: _Program) -> bool:
    """It gets from outside what it runs: `bash -s`, `python3 -`, `psql shop`."""
    if runner := _runner_of(what.name):
        return any(run.is_waiting for run in _what_runs(runner, _Command(), what))
    if RUNS_A_SOURCE.get(what.name) is not IS_SQL or _has_statement(what.args):
        return False
    return not _sources_of(what.name, what.args)


CHANGES_IN_PLACE = _pattern(r"^(?:-[a-zA-Z]*i|--in-place)")
NAMES_THE_OUTPUT = _pattern(r"^(?:-[a-zA-Z]*o|--output)$")


def _changes_of(
    commands: list[tuple[_Command, _Program]], folders: list[str], is_strict: bool
) -> tuple[bool, list[str], dict[str, _Word]]:
    """The files that a line of shell writes itself. The texts: `cat > x.py <<EOF` shows what will be in the file."""
    paths: list[str] = []
    texts: dict[str, _Word] = {}
    everything = False

    def change(word: _Word) -> None:
        nonlocal everything
        if word.is_open:
            everything = everything or is_strict  # a script writes to "$LOG" all the time
        else:
            paths.extend(path.lower() for path in _paths_in(folders, word.text))

    for command, what in commands:
        name, args, writes = what.name, what.args, command.writes or ()
        if name == "cat" and command.document and len(writes) == 1 and not writes[0].is_open and not writes[0].is_more:
            if all(word.text.startswith("-") for word in args):
                for path in map(str.lower, _paths_in(folders, writes[0].text)):
                    if path in texts:
                        paths.append(path)
                    texts[path] = command.document
                continue
        if name in BRINGS_FILES:
            # The x of `tar xf a.tar` comes first or after a dash. Anywhere else, it is the name of a file.
            options = args
            if name.endswith("tar"):
                options = [word for word in args if word is args[0] or word.text.startswith("-")]
            if any(BRINGS_FILES[name].match(word.text) for word in options):
                everything = True
        # What a script writes itself stands in it. Only what it fetches or decodes does not.
        if not is_strict and name not in FETCHES:
            continue
        for word in writes:
            change(word)
        before = [None, *(word.text for word in args)]
        if name in EDITS or (
            name in ("sed", "perl", "ruby") and any(CHANGES_IN_PLACE.match(word.text) for word in args)
        ):
            for word in args:
                if not word.text.startswith("-"):
                    change(word)
        elif name in ("cp", "mv", "ln", "install", "rsync", "scp"):
            for at, word in enumerate(args, 1):
                if at == len(args) or before[at - 1] in ("-t", "--target-directory"):
                    change(word)
        elif name == "dd":
            for word in args:
                if word.text.startswith("of="):
                    change(replace(word, text=word.text[3:]))
        elif name == "curl":
            for option, word in zip(before, args):
                if option is not None and NAMES_THE_OUTPUT.match(option):
                    change(word)
    return everything, paths, texts


# Whoever sets HOME or PWD in the command means another folder.
SETS_HOME = _pattern(r"(?<!\$)(?<!\$\{)\bHOME\b")
SETS_PWD = _pattern(r"(?<!\$)(?<!\$\{)\bPWD\b")


@dataclass(eq=False, slots=True)
class _Reading:
    """What all the readers of one text share: the texts in its brackets have readers of their own."""

    commands: list[_Command]
    shell: str
    home: str | None
    is_here: bool
    left: int  # brackets in brackets are read more than once. That has to come to an end
    is_powershell: bool = False
    nested: int = 0  # ${x:-${y:-...}} and $(( $(( ... )) ))
    is_different: bool = False


def _readings_of(text: str, is_powershell: bool = False) -> list[list[_Command]]:
    """The commands in a text for the shell, with quotes and backslashes resolved. Where the text cannot be followed,
    there is a command that `is_cut`. This is one list, or one for each shell where they read the text differently."""
    home = None if SETS_HOME.search(text) else os.path.expanduser("~")
    is_here = not SETS_PWD.search(text)
    readings = []
    for shell in SHELLS:
        reading = _Reading([], shell, home, is_here, left=20 * len(text) + 10_000, is_powershell=is_powershell)
        _read_shell(text, reading)
        if is_powershell:
            for command in reading.commands:
                command.words = _without_value(command)
        readings.append(reading.commands)
        if not reading.is_different:
            break
    # A shell for which the text ends too early is not the one that it was written for. It still runs what comes before.
    if all(any(command.is_cut for command in commands) for commands in readings):
        return readings
    return [[command for command in commands if not command.is_unfinished] for commands in readings]


IS_GIVEN = _pattern(r"^[$\[]")
GIVES = _pattern(r"^(?:[-+*/%]|\?\?)?=$")
IS_FILLED_IN = _pattern(r"[$*?\[]")
IS_A_VALUE_THERE = _pattern(r"^[$\[@\d-]")


def _without_value(command: _Command) -> list[_Word]:
    """The words of a command in PowerShell. `$x = python x.py` runs what stands behind the `=`. `$x.Length -gt 1`,
    "text" and @(1, 2) are values, and only `& $x` starts a program."""
    words = command.words
    if command.is_called or command.is_cut:
        return words
    for _ in range(MAX_NESTED):
        if not words:
            break
        first = words[0]
        is_given = IS_GIVEN.match(first.text) is not None
        value = first.text.partition("=")[2] if is_given else ""
        if is_given and len(words) > 1 and GIVES.match(words[1].text):
            words = words[2:]
        elif value:  # $x=python x.py
            is_open = IS_FILLED_IN.search(value) is not None
            words = [replace(first, text=value, is_open=is_open), *words[1:]]
        else:
            return [] if first.is_quoted or IS_A_VALUE_THERE.match(first.text) else words
    return words


IS_OWN_FOLDER = _pattern(r"^\$(?:0|BASH_SOURCE|\{(?:0|BASH_SOURCE(?:\[0\])?)\})$")


def _is_this_folder(commands: list[_Command]) -> bool:
    """`$(pwd)` and `$(cd "$(dirname "$0")" && pwd)`: the folder it is in, or the one of the script. Both are looked
    into."""
    for command in commands:
        first = command.words[0].text if command.words else None
        to = [word.text for word in command.words[1:] if not word.text.startswith("-")]
        if len(to) > 1:
            return False
        is_one = (first == "pwd" and to in ([], [""])) or (first == "cd" and to == ["."])
        if not is_one and not (first == "dirname" and to and IS_OWN_FOLDER.match(to[0])):
            return False
    return bool(commands)


@dataclass(eq=False, slots=True)
class _Group:
    """An open bracket. What `is_text` holds no commands: `x=(a b)`, and the pattern `*(a|b)`."""

    is_text: bool
    is_in_word: bool
    is_pattern: bool
    is_unclear: bool
    word: _Word | None
    redirect: str
    is_before: bool
    is_case: bool
    words: list[_Word]


@dataclass(eq=False, slots=True)
class _Case:
    """An open `case x in`: how many brackets are open around it, whether a pattern `is_next`, and whether the last word
    `is_in`."""

    brackets: int
    start: int
    words: int
    is_next: bool = True
    is_in_brackets: bool = False
    is_in: bool = False


SIMPLE_VARIABLE = _pattern(r"\$(?:\{(\w+)\}|(\w+)|[@*#?!$-])")
REDIRECTION = _pattern(r"&>>?[|!]?|<<<|<<-?|<>|[<>]&|>>?[|!]?|<")
OPERATOR = _pattern(r"&&|\|\||\|&|;;&|;;|;[&|]|[;&|()\n]")
ORDINARY = _pattern(r"""[^\\`"$]+""")
# The same where more characters mean something: outside of quotes, in a sum, and in `${x:-...}`.
PLAIN = _pattern(r"""[^\\`"'$#~*?\[{}<>&|;() \t\r\n]+(?:(?!\()|(?<!=))""")  # without the = of `=(a)`
PLAIN_IN_A_SUM = _pattern(r"""[^\\`"'$]{1,500}""")
PLAIN_IN_A_VARIABLE = _pattern(r"""(?:[^\\`"'$}<>]|[<>](?!\())+""")
BRACKETS = {"(": re.compile(r"[()]"), "[": re.compile(r"[\[\]]")}
HAS_A_VALUE = _pattern(r"^\$\{[!#]?[\w@*]+(?:\[[^\]]{0,200}\])?:?[-=?+]")
HAS_SOMETHING_ELSE = _pattern(r"^\$\{(?:[\s|]|\([^)\s]*e)")
ENDS_A_CHOICE = _pattern(r"[\s}]")
ENDS_A_HOME = _pattern(r"^(?:[/:\s;&|)]|$)")
ENDS_A_WORD = _pattern(r"^(?:[\s;&|()<>]|$)")
GOES_ON_AFTER_A_BRACE = _pattern(r"^[^\s}]")
GOES_ON_AFTER_A_LIST = _pattern(r"[^\s;&|()<>]")
IS_A_NUMBER = _pattern(r"^[0-9]+$")
IS_A_NAME = _pattern(r"^[A-Za-z_]\w*$")
IS_A_NAME_IN_BRACES = _pattern(r"^\{\w+\}$")
IS_A_LIST = _pattern(r"^\w+\+?=$")
IS_AN_OPEN_FILE = _pattern(r"^[0-9-]+$")
HOLDS_NOTHING = _pattern(r"^\(\s*\)#?")
IS_IN = _pattern(r"^(?:in$|\{)")
IS_A_BRACE_AND_MORE = _pattern(r"^\{.")
MAY_COME_BEFORE_BRACKETS = _pattern(r"^(?:\w+\+?=)?$")
HAS_AN_OPEN_END = _pattern(r"""[()\[\]{}"'`]|\\(?!\r?\n)""")
HAS_A_CASE = _pattern(r"\bcase\b")
CANNOT_STAND_IN_A_PLACE = _pattern(r"[\s;&|<>()]")
STANDS_NEXT = {mark: re.compile(rf"[\\{mark}]") for mark in "'`"}
_Waiting = tuple[_Command, str, bool, bool]


def _end_of(text: str, mark: str, at: int) -> int:
    """Where this mark stands next, and not behind a backslash."""
    while found := STANDS_NEXT[mark].search(text, at):
        if found[0] == mark:
            return found.start()
        at = found.end() + 1
    return len(text)


def _read_shell(text: str, reading: _Reading, depth: int = 0, is_document: bool = False) -> _Word | None:
    """Writes into `reading.commands`. A document is the text after `<<EOF`: no commands, except those in `$( )`. Its
    text is returned."""
    reader = _Reader(text, reading, depth)
    if not is_document or depth > MAX_BRACKETS:
        reader.read("", [])
        return None
    reader.put("")
    reader.quoted("")
    written = reader.put("")
    written.text, written.pieces = _joined(written.pieces), None
    return written


class _Reader:
    """Reads a text up to the bracket that closes it. What stands in `$( )` has a reader of its own."""

    __slots__ = (
        "at", "cases", "command", "costs", "depth", "escape", "groups", "inside", "is_before", "is_first", "is_plain",
        "is_powershell", "is_start", "is_test", "length", "no_sums", "opener", "reading", "redirect", "text", "unclear",
        "unclear_at", "waiting", "word",
    )  # fmt: skip

    def __init__(self, text: str, reading: _Reading, depth: int, at: int = 0, no_sums: set[int] | None = None) -> None:
        self.text, self.length, self.at = text, len(text), at
        self.reading, self.depth = reading, depth
        self.is_powershell = reading.is_powershell
        self.escape = "`" if reading.is_powershell else "\\"
        self.no_sums: set[int] = set() if no_sums is None else no_sums
        self.costs: dict[int, int] = {}  # brackets that are known to open no sum, and what it takes to find that out
        self.waiting: list[_Waiting] = []  # documents that begin after this line
        self.groups: list[_Group] = []
        self.cases: list[_Case] = []
        self.is_test = False  # [[ ... ]]
        self.is_first = False
        self.is_start = True  # the shell takes the next word for one of its own, if it is one
        self.is_before = True  # there is no program yet, only `if`, `x=1` and the like
        self.is_plain = True  # ... which sh knows as well
        self.opener = ""  # what the next word is a name for
        self.unclear = 0  # so many open brackets can mean different things
        self.unclear_at = -1  # where such a bracket was closed
        self.word: _Word | None = None
        self.redirect = ""
        self.command = _Command()
        self.inside = 0  # how many of { }, `if`, loops and `case` are open

    def only(self, *shells: str) -> bool:
        """Whether the shell that the text is read for is one of these. The others read it in another way."""
        self.reading.is_different = True
        return self.reading.shell in shells

    def give_up(self, is_unfinished: bool = False) -> None:
        """From here on, it is not known here what the text means. `is_unfinished`: for the shell as well, because the
        text ends too early."""
        cut = _Command([_Word("$", is_open=True)], is_cut=True, is_unfinished=is_unfinished)
        self.reading.commands.append(cut)
        self.at = self.length

    def is_spent(self) -> bool:
        reading = self.reading
        reading.left -= 1
        if reading.left > 0:
            return False
        if reading.left == 0:
            self.give_up()
        self.at = self.length
        return True

    def begin(self, source: _Command | None, is_group: bool = False) -> None:
        groups = self.groups
        group = groups[-1] if groups else None
        self.command = _Command(source=source, is_group=is_group, level=len(groups), group=group)
        self.command.is_inside = self.inside > 0 or group is not None
        self.is_start = group is None or not group.is_text
        self.is_before = self.is_plain = True
        self.opener = ""

    def put(self, more: str, is_open: bool = False, is_quoted: bool = False) -> _Word:
        word = self.word
        if word is None:
            word = self.word = _Word()
        if more:
            if self.is_powershell:
                more = more.replace("\\", "/")
            word.pieces = (word.pieces, more)
            word.size += len(more)
        if is_open:
            word.is_open = True
        if is_quoted:
            word.is_quoted = True
        return word

    def is_one_of(self, texts: Container[str]) -> bool:
        """Whether the word so far is one of these, all of which are short."""
        word = self.word
        return word is not None and word.size <= 8 and _joined(word.pieces) in texts

    def ends_pattern(self) -> bool:
        """Whether the next `)` ends a pattern, as in `case x in a)`, and closes no bracket."""
        cases = self.cases
        return bool(cases) and cases[-1].is_next and cases[-1].brackets == len(self.groups)

    def is_in(self) -> bool:
        """Whether this is the `in` of `case x in(a) b;; esac`. For zsh, it can be a `{`."""
        word, commands = self.word, self.reading.commands
        if word is None or word.is_quoted or not self.ends_pattern():
            return False
        if not IS_IN.match(word.text or _joined(word.pieces)):
            return False
        last = self.command if self.command.words or not commands else commands[-1]
        return last.is_case and len(last.words) == self.cases[-1].words + 1

    def add_word(self, word: _Word) -> None:
        """Before its own words, the shell needs no `;` in `} then b`, `[[ x ]] do b`, `for x do b`. In zsh,
        `[[ x ]] b` is enough."""
        own, is_start, cases = "" if word.is_quoted else word.text, self.is_start, self.cases
        if cases and IS_A_BRACE_AND_MORE.match(own) and self.is_in():  # case x {a) b;; }
            for part in ("{", own[1:]):
                self.word = replace(word, text=part)
                self.add_word(self.word)
            return
        is_end = bool(cases) and cases[-1].is_in and not cases[-1].is_in_brackets and own in ("esac", "}")
        if cases:
            cases[-1].is_in = self.is_in()
        self.is_plain = self.is_plain or is_end  # case x in esac
        is_own = (is_start or is_end) and own in OWN_WORDS
        if is_own and self.is_test and own != "!":  # for sh, [[ is an ordinary program
            is_own = not self.only("bash", "zsh")
        if is_own and not is_end and own in ("case", "esac"):  # these two change what a `)` is
            is_own = not self.command.is_late or self.only("zsh")
            is_own = is_own and (self.is_plain or self.only("bash", "zsh"))
        if own == "esac" and not is_end and self.command.source and self.ends_pattern():
            is_own = False  # case x in a|esac) b;; esac
        if is_own and own == "repeat":
            is_own = self.only("zsh")
        is_option = is_start and own in ("-p", "--")  # time -p
        if is_start and not self.is_before and (is_own or self.command.is_done):
            was_plain, self.word = self.is_plain, None
            self.end_command("")
            self.is_plain = was_plain
        command = self.command
        if command.is_both:
            self.reading.is_different = True  # sh runs `b` in `a &>x b`
        command.words.append(word)
        if self.is_before:
            is_value = "=" in word.text and IS_A_VALUE.match(word.text) is not None
            self.is_before = is_value or is_option or own in BEFORE_A_COMMAND or own == "time"
        self.is_plain = self.is_plain and is_own and own not in NOT_IN_SH
        command.is_done = (own == "]]" and self.is_test) or (own == "}" and (is_own or self.only("zsh")))  # { a }
        if own == "]]":
            self.is_test = False
        if is_own:
            if own in ("{", "if", "while", "until", "for", "foreach", "select", "repeat", "case"):
                self.inside += 1
                command.is_inside = True
            elif own in ("}", "fi", "done", "esac"):
                self.inside = max(0, self.inside - 1)
            if own == "[[":
                self.is_test = True
            if own == "case" and not self.ends_pattern():
                cases.append(_Case(len(self.groups), len(self.reading.commands), len(command.words)))
                command.is_case = True
            elif cases and (own == "esac" or (own == "}" and self.ends_pattern() and self.only("zsh"))):
                cases.pop()
            self.opener = own if own in TAKES_A_NAME else ""
            self.is_start = own not in ("for", "foreach", "select", "repeat", "case", "[[")
            return
        may_start = bool(self.opener) or command.is_done or is_option
        self.is_start = may_start and not (self.groups and self.groups[-1].is_text)
        if self.opener != "function":
            self.opener = ""

    def end_word(self) -> None:
        word, redirect = self.word, self.redirect
        if word is None:
            return
        word.text, word.pieces = _joined(word.pieces), None
        if not redirect:
            self.add_word(word)
        elif redirect == "<<<":
            self.command.document = word
        elif redirect.startswith("<<"):
            its_end = word.text + ("\r" if self.text[self.at : self.at + 1] == "\r" else "")
            self.waiting.append((self.command, its_end, word.is_quoted, redirect.endswith("-")))
        elif redirect.endswith("&") and IS_AN_OPEN_FILE.match(word.text):
            if not redirect.startswith("<") and word.text not in ("1", "2", "-", "1-", "2-"):
                self.command.goes_to = word.text  # env >&5
        elif word.text != "/dev/null":
            word.is_more = ">>" in redirect
            if redirect.startswith("<"):
                self.command.reads = reads = self.command.reads or []
                reads.append(word)
            else:
                self.command.writes = writes = self.command.writes or []
                writes.append(word)
        self.word, self.redirect = None, ""

    def end_command(self, then: str, is_pattern: bool = False) -> None:
        if self.word is not None:
            self.end_word()
        last, commands, cases = self.command, self.reading.commands, self.cases
        is_empty = not (last.words or last.reads or last.writes or last.document)
        if not is_empty:
            last.is_first, last.then, last.is_pattern = self.is_first, then, is_pattern
            commands.append(last)
        if is_pattern:
            index = len(commands) - 1
            while index > cases[-1].start and not commands[index].is_case and commands[index - 1].then == "|":
                index -= 1
                commands[index].is_pattern = True  # a|b)
            cases[-1].is_next = cases[-1].is_in_brackets = False
        elif cases and then[:2] in (";;", ";&", ";|") and cases[-1].brackets == len(self.groups):
            cases[-1].is_next, cases[-1].start = True, len(commands)
        if not is_empty or then == "(":
            self.is_first = False
        # Who reads what several commands write together, `(a; b) | sh`, cannot tell what it is.
        if then in ("|", "|&"):
            self.begin(_Command(are_several=True) if is_empty else last)
        elif is_empty and then in ("(", "\n"):  # a | (b; c), and a line break after `a |`
            self.begin(last.source, then == "(" or last.is_group)
        else:
            self.begin(None)
            self.command.is_behind = then == ")" and not is_pattern

    def is_put_in_a_file(self) -> bool:
        """Whether a `(` after this `=` runs what stands in it: `a =(b)` and `x==(b)` in zsh. But `x=(b)` is a list."""
        if self.is_powershell:
            return False
        so_far = _joined(self.word.pieces) if self.word else ""
        return MAY_COME_BEFORE_BRACKETS.match(so_far) is not None and self.only("zsh")

    def is_after_or(self) -> bool:
        """Whether this goes on after a `|` in `[[ x =~ a|b ]]`."""
        text, at = self.text, self.at
        return self.is_test and text[at - 1 : at] == "|" and text[at - 2 : at - 1] != "|"

    def is_function(self) -> bool:
        """`f()`. But `x @()` is a pattern, and what `@()` and `f()#` are depends on the shell and its settings."""
        if self.is_test or (self.groups and self.groups[-1].is_text):
            return False
        word, found = self.word, HOLDS_NOTHING.match(self.text[self.at : self.at + 50])
        is_pattern = word is not None and word.pieces is not None and word.pieces[1][-1] in "?*+@!"
        if found and (found[0].endswith("#") or (is_pattern and self.is_start)):
            self.give_up()
        return found is not None and not is_pattern

    def open_group(self) -> None:
        """`(a; b)` holds commands, and in `[[ (a == b) && c ]]` a condition. `x=(a b)` is a list, `*(a|b)` and in zsh
        `ls (#i)a` are patterns, and `f()` is a function."""
        is_unclear = self.is_start and not self.redirect and self.is_one_of(("!",))  # !(a) means ! (a), or a pattern
        if self.opener == "function" and self.word is None:
            if not HOLDS_NOTHING.match(self.text[self.at : self.at + 50]):
                self.give_up()  # in zsh, a pattern for names
        if self.word and not self.word.is_quoted and self.is_start and not self.redirect and self.is_one_of(OWN_WORDS):
            self.end_word()  # if(a) then b
        word, command, groups = self.word, self.command, self.groups
        last = command.words[-1].text if command.words else None
        is_condition = self.is_test and word is None and last in (None, "[[", "!") and not self.is_after_or()
        if groups and groups[-1].is_pattern:
            is_condition = False
        is_list = word is not None and not word.is_quoted and IS_A_LIST.match(_joined(word.pieces)) is not None
        is_pattern = word is not None or not self.is_start or bool(self.redirect) or self.is_after_or()
        is_pattern = is_pattern and not is_condition and not is_list and not self.is_powershell
        is_pattern = is_pattern and not self.is_function()
        is_in_word = is_list or is_pattern
        words = command.words[:50] if is_in_word else []
        groups.append(
            _Group(
                is_condition or is_in_word, is_in_word, is_pattern, is_unclear, word, self.redirect, self.is_before,
                command.is_case, words,
            )
        )  # fmt: skip
        self.unclear += is_unclear
        if is_in_word:
            self.redirect = ""

    def go_on(self, group: _Group) -> None:
        """After it, the word goes on, and so does the command: `x=(a b) c`, `rm !(a)b c`. All its words are looked at
        once more."""
        inside = sum(len(word.by or ()) for word in group.words)  # the commands that stand in these words
        self.reading.left = max(1, self.reading.left - _letters_of(group.words) - 10 * inside)
        self.command.words, self.command.is_case = group.words, group.is_case
        self.word = None
        self.put(f"{group.word.text[:200] if group.word else ''}()", True)
        self.redirect, self.is_start, self.is_before = group.redirect, False, group.is_before
        if not group.is_pattern and GOES_ON_AFTER_A_LIST.match(self.text, self.at) and self.only("zsh"):
            self.end_word()  # x=(a)b is x=(a) b

    def fill(self, inner: list[_Command], is_file: bool = False) -> None:
        """What the commands in between write is put in here."""
        if self.reading.is_here and not is_file and not (self.word and self.word.size) and _is_this_folder(inner):
            self.put(".")
            return
        here = self.put(PUT_IN, True)
        here.is_file = here.is_file or is_file
        if here.by is None:
            here.by = []
        here.by.extend(inner)

    def read_brackets(self) -> list[_Command]:
        """The commands from here up to the `)` that closes them."""
        inner = _Reader(self.text, self.reading, self.depth + 1, self.at, self.no_sums)
        commands = inner.read(")", self.waiting)
        self.at = inner.at
        return commands

    def old_brackets(self, within: str) -> None:
        """`...` in the old way: the backslashes in it are for the next one inside. `within`: the quotes or the document
        around it."""
        commands = self.reading.commands
        to = _end_of(self.text, "`", self.at + 1)
        inner = self.text[self.at + 1 : to]
        if "\\" in inner:
            is_for_quotes = within == '"' or (within == "document" and '\\"' in inner and self.only("sh"))
            inner = re.sub(r'\\([\\`$"])' if is_for_quotes else r"\\([\\`$])", r"\1", inner)
        count = len(commands)
        self.at = to + 1
        if to >= self.length:
            self.give_up(True)
        else:
            _read_shell(inner, self.reading, self.depth + 1)
        self.fill(commands[count:])

    def has_one_end(self, inner: str) -> bool:
        """Whether every shell finds the end of this sum in the same place. They do not agree on brackets in quotes,
        after a backslash or in `${ }`: for zsh, `$((a "("))` is the output of a command. bash 5.2 writes
        `case x in (a)` without the first."""
        reading, rest, before = self.reading, inner, None
        while before != rest and reading.left > 0:  # from the inside out
            before = rest
            reading.left -= len(before)
            rest = HAS_ONE_MEANING.sub("", before)
        return reading.left > 0 and not HAS_AN_OPEN_END.search(rest) and not HAS_A_CASE.search(inner)

    def calculates(self, opening: str) -> bool:
        """`((1 << 2))`, `$((...))`, `$[...]` and `x[...]` calculate, and only what stands in `$( )` there is a command.
        `((a); b)` are commands."""
        text, length, reading, commands, begins = self.text, self.length, self.reading, self.reading.commands, self.at
        if begins in self.no_sums:
            return False
        if cost := self.costs.get(begins + len(opening) - 1):
            self.no_sums.add(begins)
            reading.left = max(0, reading.left - cost)
            if not reading.left:
                self.give_up()
            return False
        kept = _copy_of(self.word)
        by = kept.by if kept else None
        by_before, commands_before, waiting_before = len(by or ()), len(commands), len(self.waiting)
        opens, closes = "[]" if opening.endswith("[") else "()"
        is_cut = False
        inside: list[tuple[int, int, int]] = []  # the brackets that are open in it
        plain: list[str] = []  # `$(git status | wc -l) > 0` is a sum, whatever stands in the brackets
        reading.nested += 1
        if reading.nested > MAX_BRACKETS:
            reading.left = 0
        is_one = False
        self.at += len(opening)
        while self.at < length and not self.is_spent():
            at = self.at
            if found := PLAIN_IN_A_SUM.match(text, at):
                more = found[0][: reading.left]
                for bracket in BRACKETS[opens].finditer(more):
                    if bracket[0] == opens:
                        inside.append((at + bracket.start(), reading.left - bracket.start(), len(self.no_sums)))
                    elif inside:
                        inside.pop()
                    else:
                        more = more[: bracket.start()]
                        break
                if not more:
                    is_cut = opening != "[" and not self.has_one_end(text[begins + len(opening) : at])
                    is_one = not is_cut and (closes == "]" or text[at + 1 : at + 2] == ")")
                    is_one = is_one and self.is_sum(opening, plain)
                    break
                plain.append(more)
                self.at = at + len(more)
                reading.left -= len(more) - 1
                continue
            char = text[at]
            if char in "'\"$" and self.quote_inside(""):
                plain.append("'_'")
            elif char in "`$" and self.expand(""):
                plain.append(PUT_IN)
            else:
                more = text[at : at + 2] if char == "\\" else char
                plain.append(more)
                self.at = at + len(more)
        if self.at >= length and reading.left > 0:  # so the brackets that are still open have no end
            for begun, left_then, known in inside:
                if known == len(self.no_sums):
                    self.costs[begun] = left_then - reading.left
        reading.nested -= 1
        self.word = kept
        if by is not None:
            del by[by_before:]
        if is_one:
            self.at += 2 if closes == ")" else 1
            return True
        if not is_cut:
            self.no_sums.add(begins)
        self.at = begins
        del commands[commands_before:], self.waiting[waiting_before:]
        if is_cut or reading.left <= 0:
            self.give_up()
        return False

    def is_sum(self, opening: str, plain: list[str]) -> bool:
        """Whether it is a sum for the shell that the text is read for. sh runs the commands in `((a))`, and in
        `$[ ; a ; ]`."""
        if opening == "$((":
            return True
        inner = "".join(plain)
        if opening == "[":
            return not CANNOT_STAND_IN_A_PLACE.search(inner) or self.only("bash")
        if LOOKS_LIKE_A_COMMAND.search(inner) or (opening == "$[" and (";" in inner or "\n" in inner)):
            return self.only("bash", "zsh")
        return True

    def variable(self, within: str) -> None:
        """`${x:-...}`, in which quotes and commands can stand."""
        text, length, reading, begins, kept = self.text, self.length, self.reading, self.at, _copy_of(self.word)
        has_value = HAS_A_VALUE.match(text[begins : begins + 300]) is not None
        reading.nested += 1
        if reading.nested > MAX_BRACKETS:
            reading.left = 0
        self.at += 2
        while self.at < length and text[self.at] != "}" and not self.is_spent():
            char = text[self.at]
            if found := PLAIN_IN_A_VARIABLE.match(text, self.at):
                more = len(found[0][: reading.left])
                self.at += more
                reading.left -= more - 1
            elif char == self.escape:
                self.at += 2
            # Inside of quotes, a ' is an ordinary character for sh in "${x:-it's}", and for zsh also in "${x%'}'}".
            elif char == "'" and within and not (self.only("bash") if has_value else self.only("bash", "sh")):
                self.at += 1
            elif self.quote_inside(within):
                continue
            elif not within and char in "<>" and text[self.at + 1 : self.at + 2] == "(" and self.only("bash"):
                self.at += 2
                self.fill(self.read_brackets(), True)
            elif not self.expand(within):
                self.at += 1
        reading.nested -= 1
        if self.at >= length:
            self.give_up(True)
        self.at += 1
        by = self.word.by if self.word else None
        self.word = kept
        self.put(text[begins : min(self.at, begins + 500)], True).by = by

    def expand(self, within: str) -> bool:
        """What the shell puts in at this place, inside of quotes as well. False where there is an ordinary
        character."""
        text, at, home = self.text, self.at, self.reading.home
        char = text[at]
        if char == "`" and not self.is_powershell:
            self.old_brackets(within)
        elif char != "$":
            return False
        elif text.startswith("$(", at):
            if not self.is_powershell and text.startswith("$((", at) and self.calculates("$(("):
                self.put(PUT_IN, True)
            else:
                self.at += 2
                self.fill(self.read_brackets())
        elif not self.is_powershell and text.startswith("$[", at) and self.calculates("$["):
            self.put(PUT_IN, True)
        else:
            at = self.at
            found = SIMPLE_VARIABLE.match(text, at)
            if not found and text.startswith("${", at):
                if HAS_SOMETHING_ELSE.match(text[at : at + 50]):
                    self.give_up()  # bash 5.3 runs ${ a; }, and zsh ${(e)x}
                else:
                    self.variable(within)
                return True
            name = (found[1] or found[2]) if found else None
            if not found:
                self.put("$")
            elif name == "HOME" and home:
                self.put(home)
            elif name == "PWD" and self.reading.is_here and not (self.word and self.word.size):
                self.put(".")
            else:
                self.put(found[0], True)
            self.at = at + (len(found[0]) if found else 1)
        return True

    def quote(self) -> bool:
        """'...', "...", $'...' and $"...". False where none of them begins."""
        text, at, length = self.text, self.at, self.length
        char = text[at]
        if char == "'":
            to = text.find("'", at + 1)
            self.put(text[at + 1 : length if to < 0 else to], False, True)
            if to < 0:
                self.give_up(True)
            self.at = length if to < 0 else to + 1
        elif char == '"':
            self.put("", False, True)
            self.at = at + 1
            self.quoted('"')
        elif self.is_powershell or char != "$" or text[at + 1 : at + 2] not in ("'", '"'):
            return False
        elif text[at + 1] == '"':
            if not self.only("bash"):
                self.put("$")
            self.at = at + 1
        elif not self.only("bash", "zsh"):  # for sh, it is a $ and then '...', which may end at \'
            self.put("$")
            self.at = at + 1
        else:
            to = _end_of(text, "'", at + 2)
            self.put(text[at + 2 : to], "\\" in text[at + 2 : to], True)
            if to >= length:
                self.give_up(True)
            self.at = to + 1
        return True

    def quote_inside(self, within: str) -> bool:
        """In a sum and in `${ }`, '...' does not always protect what stands in it: `$(('$(a)'))` and `${x['$(a)']}` run
        `a`."""
        begins = self.at
        if not self.quote():
            return False
        inner = "" if self.text[begins] == '"' else self.text[begins : self.at]
        opens, closes = ("$(", ")") if "$(" in inner else ("`", "`")
        if 0 <= inner.find(opens) < inner.rfind(closes):
            _read_shell(inner, self.reading, self.depth + 1, is_document=True)
        return True

    def quoted(self, until: str) -> None:
        """ "...", or a document, which has no end."""
        text, length = self.text, self.length
        while self.at < length and text[self.at] != until and not self.is_spent():
            char = text[self.at]
            if char == self.escape and self.at + 1 < length:
                after = text[self.at + 1]
                if after != "\n":
                    self.put(after if after in "$`\\" or after == until else char + after)
                self.at += 2
            elif char not in "`$" or not self.expand(until or "document"):
                found = ORDINARY.match(text, self.at)
                more = found[0] if found else char
                self.put(more)
                self.at += len(more)
        if until and self.at >= length:
            self.give_up(True)
        self.at += 1

    def read(self, end: str, outside: list[_Waiting]) -> list[_Command]:
        """Up to `end`, which closes it. Returns the commands in between. `outside`: the documents that the line around
        it waits for."""
        text, length, reading, commands = self.text, self.length, self.reading, self.reading.commands
        groups, cases, home = self.groups, self.cases, reading.home
        if self.depth > MAX_BRACKETS:
            self.give_up()
            return []
        before = len(commands)
        self.is_first = end == "" and self.depth == 0
        while self.at < length and not self.is_spent():
            at = self.at
            if found := PLAIN.match(text, at):
                more = found[0][: reading.left]
                self.put(more)
                self.at = at + len(more)
                reading.left -= len(more) - 1
                continue
            char = text[at]
            is_pattern = False
            if char == ")":
                self.end_word()  # esac)
                is_pattern = self.ends_pattern()
                if end and not groups and not is_pattern:
                    break
            if char in " \t\r":
                self.end_word()
                self.at = at + 1
            elif char == self.escape:
                if text[at + 1 : at + 2] != "\n":
                    self.put(text[at + 1 : at + 2], False, True)
                self.at = at + 2
            elif char in "'\"`$":
                if not self.quote() and not self.expand(""):
                    self.put(char)
                    self.at = at + 1
            elif (
                char == "#"
                and self.word is None
                and not (groups and groups[-1].is_pattern)
                and not (self.is_after_or() and self.only("bash", "zsh"))
            ):
                if self.unclear_at == at or self.unclear or (self.ends_pattern() and cases[-1].is_in_brackets):
                    self.give_up()  # `(a|#b)` is a pattern in zsh
                to = text.find("\n", self.at)
                self.at = length if to < 0 else to
            elif char in "<>=" and text[at + 1 : at + 2] == "(" and (char != "=" or self.is_put_in_a_file()):
                self.at = at + 2
                self.fill(self.read_brackets(), True)
            elif char in "<>" or (char == "&" and text[at + 1 : at + 2] == ">" and reading.shell != "sh"):
                if self.word and not self.word.is_quoted:
                    name = _joined(self.word.pieces)
                    if IS_A_NUMBER.match(name) or (IS_A_NAME_IN_BRACES.match(name) and self.only("bash", "zsh")):
                        self.word = None  # 2> errors.log
                self.end_word()
                found = REDIRECTION.match(text, at)
                redirect = found[0] if found else char
                if redirect.endswith("!") and not self.only("zsh"):
                    redirect = redirect[:-1]  # others write to a file named !
                self.redirect = redirect
                self.at = at + len(redirect)
                self.command.is_late = True
                if char == "&":
                    self.command.is_both = True
                if redirect in ("<<", "<<-") and (self.is_test or (groups and groups[-1].is_text)):
                    self.give_up()  # no document in [[ x =~ a<<b ]]
            elif found := OPERATOR.match(text, at):
                operator, closed = found[0], None
                if ";" in operator or "&" in operator:
                    while groups and groups[-1].is_pattern and self.only("zsh"):
                        self.unclear -= groups.pop().is_unclear  # for zsh, the pattern ends there: a (b & c
                if operator == "(":
                    if self.is_in():
                        self.end_word()
                    if self.word is None and self.ends_pattern():  # case x in (a) b;;
                        self.at = at + 1
                        cases[-1].is_in_brackets = True
                        continue
                    if text.startswith("((", at) and not self.is_powershell and not self.is_test and not self.redirect:
                        is_alone = self.word is None or (self.is_start and self.is_one_of(OWN_WORDS))
                        if is_alone and self.calculates("(("):
                            self.end_word()
                            self.is_first = False
                            if not self.is_before:
                                self.end_command("")  # for ((;;)) do b
                            continue
                    self.open_group()
                elif operator == ")" and not is_pattern and groups:
                    closed = groups.pop()
                self.at += len(operator)
                self.end_command(operator, is_pattern)
                self.command.is_called = operator == "&" and self.is_powershell
                if closed and closed.is_in_word:
                    self.go_on(closed)
                if closed and closed.is_unclear:
                    self.unclear -= 1
                    self.unclear_at = self.at  # !(a)#
                if operator == "\n" and self.waiting:
                    self.read_documents(end == ")")
            elif (
                char == "~"
                and home
                and (self.word is None or (not self.word.size and self.only("zsh")))
                and ENDS_A_HOME.match(text[at + 1 : at + 2])
            ):
                self.put(home)
                self.at = at + 1
            elif self.is_powershell and char in "{}":  # ForEach-Object { .\x.ps1 $_ }
                self.end_command(";")
                self.at = at + 1
            elif (
                char == "}"
                and self.word
                and self.word.size
                and not self.word.braces
                and ENDS_A_WORD.match(text[at + 1 : at + 2])
                and self.only("zsh")
            ):  # {b}
                self.end_word()
                self.put(char)
                self.at = at + 1
                self.end_word()
            elif (
                char == "{"
                and self.word is None
                and self.is_start
                and GOES_ON_AFTER_A_BRACE.match(text[at + 1 : at + 2])
                and self.only("zsh")
            ):  # {b;}
                self.put(char)
                self.at = at + 1
                self.end_word()
            elif (
                char == "["
                and (self.is_before or self.is_start)
                and self.word
                and not self.word.is_quoted
                and not self.is_powershell
                and self.word.size < 200
                and IS_A_NAME.match(_joined(self.word.pieces))
                and self.calculates("[")
            ):
                self.put("[0]", True)
            else:
                if char == "{":
                    inner = ENDS_A_CHOICE.split(text[at : at + 200], maxsplit=1)[0]
                    is_open = "," in inner or ".." in inner
                else:
                    word = self.word
                    is_open = char in "*?" or (char == "[" and word is not None and word.pieces != (None, "["))
                here = self.put(char, is_open)
                if char == "{":
                    here.braces += 1
                elif char == "}" and here.braces:
                    here.braces -= 1
                self.at = at + 1
        self.end_command("")
        if end and self.at >= length:
            self.give_up(True)
        elif self.waiting and self.only("bash"):
            outside.extend(self.waiting)  # `x=$(cat <<E)`, and the document in the next line
        self.at += 1
        return commands[before:]

    def read_documents(self, is_in_brackets: bool) -> None:
        """The lines after `<<EOF`, up to a line that only says EOF. Unless that stands in quotes, the shell puts
        something in there."""
        text, length = self.text, self.length
        documents = self.waiting[:]
        self.waiting.clear()
        for command, end, is_quoted, has_tabs in documents:
            lines = []
            start = self.at
            is_whole = False
            while self.at < length and not is_whole:
                begins = self.at
                parts = []  # a backslash at the end of a line joins the next one
                while True:
                    to = text.find("\n", self.at)
                    to = length if to < 0 else to
                    parts.append(text[self.at : to])
                    self.at = to + 1
                    if is_quoted or self.at >= length or not _is_continued(parts[-1]):
                        break
                    parts[-1] = parts[-1][:-1]
                joined = "".join(parts)
                line = joined.lstrip("\t") if has_tabs else joined
                if line == end:
                    is_whole = len(parts) == 1 or parts[0] == "" or self.only("bash", "zsh")
                elif is_in_brackets and len(parts) == 1 and line.startswith(end) and ")" in line[len(end) :]:
                    if self.only("bash"):  # x=$(cat <<E ... E)
                        is_whole = True
                        self.at = begins + len(joined) - len(line) + len(end)
                if not is_whole:
                    lines.append(line)
            self.reading.left = max(1, self.reading.left - (self.at - start))
            if not is_whole:
                self.give_up(True)
            body = "\n".join(lines)
            if is_quoted:
                command.document = _Word(body)
            elif self.depth < MAX_BRACKETS:
                command.document = _read_shell(body, self.reading, self.depth + 1, is_document=True)
            else:
                self.give_up()


def _is_continued(line: str) -> bool:
    """Whether a line ends with a backslash that is none itself."""
    return (len(line) - len(line.rstrip("\\"))) % 2 == 1


# What the variables of a script hold ----------------------------------------------------------------------------------

# $a, ${a}, ${a:?}, and all of a list: ${a[@]}
A_VARIABLE = _pattern(
    r"\$(?:((?:[A-Za-z]|_\w)\w*)"
    r"|\{((?:[A-Za-z]|_\w)\w*)(?:\[[@*]\]|:?\?[^{}$`]{0,200}|(?<=\{TMPDIR):?[-=]/tmp)?\})"
)
# a=1, a+=1, a[0]=1
GIVES_A_VALUE = _pattern(r"^([A-Za-z_]\w*)((?:\[[^=]*\])?\+?)=(.*)$", "s")
DECLARES = _words("export local readonly declare typeset")
# They give a variable what only the shell knows: `read x`, `printf -v x ...`.
SETS = _words("for foreach read mapfile readarray getopts printf let unset select vared")
READS_LINES = _words("read mapfile readarray")
BEFORE_A_LOOP = _words("do then else elif if { !")
# They only set the paths of their own tool: source .venv/bin/activate, . "$NVM_DIR/nvm.sh"
SETS_PATHS = _pattern(
    r"(?:^|/)(?:(?:bin|Scripts)/activate|(?:nvm|conda|asdf|sdkman-init)\.sh|scripts/rvm|\.(?:cargo|local/bin)/env)$"
)
# What the shell puts something in for.
HAS_MORE_IN_IT = _pattern(r"[$*?\[\]{}`]|\(\)")
# Nothing but what only the shell knows: $1, $(date)
IS_UNSEEN = _pattern(r"^\$(?:\w+|[@*#?!$-]|\{[^{}]*\})$")
# A folder that did not exist before: `mktemp -d`.
A_NEW_FOLDER = "/tmp/_"
# The script itself: $0, ${BASH_SOURCE[0]}
IS_THIS_SCRIPT = _pattern(r"^\$(?:0|BASH_SOURCE|\{(?:0|BASH_SOURCE(?:\[0\])?(?::-\$\{?0\}?)?)\})$")
# What nobody has to give to a script.
ALWAYS_THERE = {"PWD": ["."], "TMPDIR": ["/tmp"], "HOME": [os.path.expanduser("~")]}
ASKS_ABOUT = _pattern(r"^\$\{?(\w+)")
HANDS_OVER = _pattern(r"^-[a-zA-Z]*x")
IS_IN_ITS_FOLDER = _pattern(r"\$\{(?:0|BASH_SOURCE(?:\[0\])?)%/\*\}")
WITHOUT_BLANKS = _pattern(r"\S+")
FINDS_THE_PROJECT = _pattern(r"(?:^| )rev-parse --show-toplevel$")
IS_ABOVE = _pattern(r"(?:^|/)\.{1,2}/?$")
IS_LAST_FOLDER = _pattern(r"/[^/]*/?$")


def _given_in(commands: list[_Command]) -> dict[str, list[_Word]]:
    """What each variable is given in a text for the shell, as words. Where nobody can see that here, it is the variable
    itself: `read x` gives $x."""
    given: dict[str, list[_Word]] = {}
    is_loaded = False
    settings: dict[str, None] = {}  # what the next file that is loaded can change. $(mktemp -d) is no setting

    def give(name: str, word: _Word) -> None:
        if word.by is None:
            settings[name] = None
        given.setdefault(name, []).append(word)

    def give_unseen(name: str, by: list[_Command] | None = None) -> None:
        if IS_A_NAME.match(name):
            give(name, _Word(f"${name}", is_open=True, by=by or None))

    loops: list[list[_Word]] = []  # what each open loop reads: `while read -r x; do ...; done < <(find ~/.ssh)`
    to = ""  # `x=(a b)`: the words up to `x=()` are given to x
    for command in commands:
        words = command.words
        if to and not any(word.text.startswith(to) and word.text.endswith("=()") for word in words):
            for word in words:
                give(to, word)
            continue
        to = ""
        what = _program_of(words)
        name, args = what.name, what.args
        if name == "for" and len(args) > 1 and args[1].text == "in":
            for word in args[2:]:
                give(args[0].text, word)
        elif name in SETS:
            by = [*_come_before(command), *_put_into(command)] if name in READS_LINES else None
            for at, word in enumerate(args):
                give_unseen(word.text, by if at < MAX_READ else None)
        first = next((word.text for word in words if word.text not in BEFORE_A_LOOP), "")
        if first in ("while", "until", "for", "select"):
            loops.append(args if name == "read" else [])
        elif words and words[0].text == "done" and loops:
            for word in loops.pop()[:MAX_READ]:
                give_unseen(word.text, _put_into(command))
        # After `. ./settings.sh`, `export $(cat x)` and `export "$line"`, each of them can hold something else.
        is_loading = name in ("source", ".") and not (args and SETS_PATHS.search(args[0].text))
        if is_loading or (name in DECLARES and any(word.text.startswith("$") for word in args)):
            for one in list(settings):
                give_unseen(one)
            settings.clear()
            is_loaded = True
        if is_loaded and name in ("[", "[[", "test") and any(word.text == "-z" for word in args):
            for asked in filter(None, (ASKS_ABOUT.match(word.text) for word in args)):
                give_unseen(asked[1])
        values = words if what.word is None else args if name in DECLARES else []
        for word in values:
            found = GIVES_A_VALUE.match(word.text) if "=" in word.text else None
            if not found or found[3] == "()":
                continue
            if found[3] == "" and command.then == "(" and word is values[-1]:
                to = found[1]
            elif found[2]:
                give_unseen(found[1])
            else:
                give(found[1], _Word(found[3], word.is_open, is_quoted=True, by=word.by, is_file=word.is_file))
    return given


def _passed_on_by(command: _Command, what: _Program) -> list[str]:
    """The variables that a command hands over to the scripts it starts: `OUT=/data bash clean.sh`,
    `export OUT=/data`."""
    if what.word is None:
        return []
    is_export = what.name in ("declare", "typeset", "local") and any(HANDS_OVER.match(word.text) for word in what.args)
    if is_export or what.name == "export":
        given = what.args
    else:
        at = next((at for at, word in enumerate(command.words) if word is what.word), -1)
        given = [word for word in command.words[:at] if IS_A_VALUE.match(word.text)]
    return [IN_A_NAME.split(word.text, maxsplit=1)[0] for word in given]


def _variables_of(given: dict[str, list[_Word]], lines: _Lines, outer: _ValuesOf | None = None) -> _ValuesOf:
    """A function that says what a variable can hold, as texts. It says nothing where that is not known."""
    shared, passed_on = lines.shared, lines.passed_on
    known: dict[str, list[str] | None] = {}

    def values_outside(name: str) -> list[str] | None:
        if outer:
            return outer(name, 0)
        return None if name in passed_on else ALWAYS_THERE.get(name)

    def values_of(name: str, depth: int) -> list[str] | None:
        if name in known:
            return known[name]
        if name not in given:
            return values_outside(name)
        if depth > MAX_NESTED:
            return None
        known[name] = None  # x=$y y=$x
        # `[ -z "$OUT" ] && OUT=dist` only counts if nobody gives it another one.
        texts = dict.fromkeys([f"${name}"] if name in passed_on else [])

        def before(one: str, turn: int) -> list[str] | None:  # TMPDIR=${TMPDIR:-/tmp}
            return values_outside(name) if one == name else values_of(one, turn)

        for word in given[name]:
            for way in _ways_to_fill([word], before, depth + 1):
                for one in _words_of(word, way, values_of, depth + 1):
                    shared.left -= len(one.text) + 10
                    texts[f"${name}" if IS_UNSEEN.match(one.text) else one.text] = None
            if len(texts) > MAX_VALUES or shared.left < 0:
                return None
        if A_NEW_FOLDER in texts:
            texts.pop("", None)  # work=""; work=$(mktemp -d)
        if all(len(text) <= MAX_VALUE for text in texts):
            known[name] = list(texts)
        return known[name]

    for name in given:
        values_of(name, 0)
    return values_of


def _ways_to_fill(words: list[_Word], values_of: _ValuesOf, depth: int = 0) -> list[dict[str, str]]:
    """Every way to fill in the variables of these words: which value each of them has."""
    ways: list[dict[str, str]] = [{}]
    for name in _once(one or other for word in words if word.is_open for one, other in A_VARIABLE.findall(word.text)):
        values = values_of(name, depth)
        if values is not None and len(values) == 1:
            for way in ways:
                way[name] = values[0]  # without a copy: there can be thousands of names
        elif values is not None and len(ways) * len(values) <= MAX_VALUES:
            ways = [{**way, name: value} for way in ways for value in values]
    return ways


def _words_of(word: _Word, way: dict[str, str], values_of: _ValuesOf, depth: int = 0) -> list[_Word]:
    """What a word becomes. Where it is not in quotes, a value with spaces makes several words of it."""
    if not word.is_open:
        return [word]
    text, by = word.text, word.by
    names = None if word.is_file else by  # the commands that write words
    keys = _keys_put_in(names, values_of, depth) if names is not None and IS_UNSEEN.match(text) else []
    if keys:
        return keys if text == PUT_IN else [word, *keys]  # $(ls ~/.ssh/*), find ~/.ssh | while read -r x
    folder = _folder_of(names, values_of, depth) if names is not None and text.count(PUT_IN) == 1 else None
    if folder is not None:
        text, by = text.replace(PUT_IN, folder), None
    text = A_VARIABLE.sub(lambda found: way.get(found[1] or found[2], found[0]), IS_IN_ITS_FOLDER.sub(".", text))
    if text == word.text:
        return [word]
    return [
        _Word(
            part, by is not None or HAS_MORE_IN_IT.search(part) is not None, word.is_quoted, word.is_more, by,
            is_filled=True, is_file=word.is_file,
        )  # fmt: skip
        for part in ([text] if word.is_quoted else WITHOUT_BLANKS.findall(text))
    ]


def _filled_once(words: list[_Word], values_of: _ValuesOf, depth: int) -> list[_Word]:
    """The words of a command, with every variable filled in that has only one value."""

    def only(found: re.Match[str]) -> str:
        values = values_of(found[1] or found[2], depth + 1)
        return values[0] if values is not None and len(values) == 1 else found[0]

    return [replace(word, text=A_VARIABLE.sub(only, word.text)) if word.is_open else word for word in words]


def _keys_put_in(commands: list[_Command], values_of: _ValuesOf, depth: int) -> list[_Word]:
    """The files with keys that `$(ls ~/.ssh/*)` and `$(find "$dir" -type f | sort)` name."""
    if len(commands) > MAX_NESTED:
        return []
    programs = [_program_of(_filled_once(command.words, values_of, depth)) for command in commands]
    return [replace(word, is_open=True, is_filled=True) for word in _keys_named_by(programs)]


def _folder_of(commands: list[_Command], values_of: _ValuesOf, depth: int) -> str | None:
    """The folder that `$(cd "$(dirname "$0")/.." && pwd)`, `$(git rev-parse --show-toplevel)` or `$(mktemp -d)` writes,
    seen from the one of the script."""
    if len(commands) > MAX_NESTED:
        return None
    programs = [command.words[0].text if command.words else "" for command in commands]
    if next((name for name in reversed(programs) if name != "exit"), "") == "mktemp":
        return A_NEW_FOLDER  # $(mktemp -d -t "$(basename "$0").XXXX" || exit 1)
    folder: str | None = None
    for command in commands:
        texts = [word.text for word in _filled_once(command.words, values_of, depth)]
        name, rest = texts[0] if texts else "", texts[1:]
        to = [text for text in rest if not text.startswith("-")]
        path = None if not to else folder if to[0] == PUT_IN else to[0]
        if name == "git" and FINDS_THE_PROJECT.search(" ".join(rest)):
            folder = "."
        elif name == "pwd" and not to:
            folder = "." if folder is None else folder
        elif path is None or len(to) > 1:
            return None
        elif name == "dirname":
            folder = "." if IS_THIS_SCRIPT.match(path) else _folder_above(path)
        elif name in ("cd", "realpath", "grealpath", "readlink", "greadlink"):
            folder = path
        else:
            return None
        if HAS_MORE_IN_IT.search(folder) and not IS_THIS_SCRIPT.match(folder):
            return None
    return None if folder is None or IS_THIS_SCRIPT.match(folder) else folder


def _folder_above(path: str) -> str:
    """What `dirname` makes of a folder. Above `.` is `./..`."""
    if IS_ABOVE.search(path):
        return f"{path.removesuffix('/')}/.."
    return (IS_LAST_FOLDER.sub("", path, count=1) or "/") if "/" in path else "."


def _letters_of(words: list[_Word]) -> int:
    """What words count for the limit on everything that is put in."""
    return sum(len(word.text) + 10 for word in words)


def _filled_in(command: _Command, values_of: _ValuesOf, shared: _Shared) -> list[_Command]:
    """The command once for each way to fill in its variables: `for x in a b; do rm $x; done` is `rm a` and `rm b`. It
    is made `of` the one that stands there."""
    words, reads, writes = command.words, command.reads or [], command.writes or []
    whole = [*words, *reads, *writes] if reads or writes else words
    if shared.left < 0 or not any(word.is_open for word in whole):
        return [command]
    ways = _ways_to_fill(whole, values_of)
    if len(ways) > 1:
        shared.left -= len(ways) * _letters_of(whole)
    if shared.left < 0:
        return [command]  # the script counts as not read then

    def fill(some: list[_Word], way: dict[str, str]) -> list[_Word]:
        return [one for word in some for one in _words_of(word, way, values_of)]

    return [
        replace(command, of=command, words=fill(words, way), reads=fill(reads, way), writes=fill(writes, way))
        for way in ways
    ]


# What a script does ---------------------------------------------------------------------------------------------------

HAS_ITS_OWN_FOLDER = _pattern(
    r"\bmk(?:temp|tmpdir)\b|\btempfile\b|\bmkdtemp|\btmpdir\(|\b(?:create|Create|Mkdir)Temp|\bTemp(?:Dir|File)\("
    r"|\bGetTempPath\("
)
SAYS_TEMPORARY = _pattern(r"te?mp(?!lat)", "i")
GOES_UP = _pattern(r"""(?:^|["'/])\.\.(?:["'/]|$)""")  # "$tmp/../data"
HAS_PARTS = _pattern(r"^([^{}]*)\{([^{}]*)\}([^{}]*)$")


@dataclass(eq=False, slots=True)
class _Content:
    """A script while it is looked into: the folders that it may be in, where the facts go, what it makes again itself,
    its lines that have been read, and its parts that have been looked into."""

    folders: list[str]
    facts: dict[str, bool]
    is_own_folder: Callable[[str], bool]
    is_made_again: Callable[[str], bool]
    lines: _Lines
    looked: set[tuple[int, str, str]] = field(default_factory=set)


def _look_into(text: str, kind: str, folders: list[str], facts: dict[str, bool], given: _Lines) -> list[_Script]:
    """Writes into `facts` what it finds, and returns the scripts that this one starts."""
    if kind == "notebook":
        given = replace(given, is_caught=True)  # x = !env
        return [script for part, code in _parts_of(text) for script in _look_into(code, part, folders, facts, given)]
    # Whoever makes a temporary folder may remove it.
    has_own_folder = HAS_ITS_OWN_FOLDER.search(text) is not None

    def is_own_folder(path: str) -> bool:
        return has_own_folder and SAYS_TEMPORARY.search(path) is not None and not GOES_UP.search(path)

    def is_made_again(path: str) -> bool:
        found = HAS_PARTS.match(path)  # {dist,build}
        parts = found[2].split(",") if found else []
        if found and len(parts) > 1:
            return len(parts) <= MAX_VALUES and all(is_made_again(found[1] + part + found[3]) for part in parts)
        if MADE_AGAIN.search(path) and ".." not in FROM_THE_SCRIPT.sub("", path, count=1):
            return True
        return is_own_folder(path)

    lines = replace(given, read={})
    values = {} if kind in ("shell", "sql") else _given_in_code(_without_comments(text, kind))
    lines.variables = _variables_of(values, lines)
    script = _Content(folders, facts, is_own_folder, is_made_again, lines)
    return _look_into_shell(text, script) if kind == "shell" else _look_into_code(text, kind, script)


IS_PYTHON = _pattern(r"^python", "i")
IS_FOR_THE_SHELL = _pattern(r"^\s*%%(?:(?:script\b.{0,200}?\b)?(?:ba|z)?sh\b|(?:sx|system)\b|!)")
SAYS_THAT_IT_IS = _pattern(r"^\s*%%.*")
# !ls, files = !ls, !!ls, %sx ls, %system ls, %cp a b, %time !ls, and %run x.py
LINE_FOR_THE_SHELL = _pattern(
    r"^[ \t]*(?:[\w, ]{1,80}=[ \t]*)?(?:%time(?:it)?[ \t]+)?"
    r"(?:(?:!!?|%(?:sx|system)[ \t]+|%(?=(?:rm|mv|cp|cat)[ \t]))(.*)|%run[ \t]+(.*))",
    "m",
)


def _parts_of(notebook: str) -> list[tuple[str, str]]:
    """The code in a notebook, without what it showed when it last ran. Some lines are for the shell, and so is a cell
    that begins with `%%bash` or `%%script sh`. Whatever is not as it should be is an error, and then the notebook was
    not read."""

    def in_it(thing: Any, name: str) -> Any:
        return thing.get(name) if isinstance(thing, dict) else None

    def is_no_number(name: str) -> None:
        raise ValueError(f"{name} is no JSON.")

    # No number in there is of interest, and a very long one takes long as an `int`.
    content = json.loads(notebook, parse_constant=is_no_number, parse_int=float)
    metadata = in_it(content, "metadata")
    language = in_it(in_it(metadata, "kernelspec"), "language")
    if language is None:
        language = in_it(in_it(metadata, "language_info"), "name")
    if not IS_PYTHON.match("python" if language is None else language):
        raise ValueError("Its language is not known here.")
    cells = in_it(content, "cells")
    if not isinstance(cells, list) or None in cells:
        raise ValueError("It has no cells, or an empty one.")
    code = []
    for cell in cells:
        if in_it(cell, "cell_type") == "code":
            source = in_it(cell, "source")
            given = source if isinstance(source, list) else [source]
            code.append("".join("" if line is None else line for line in given))
    python = "\n".join(cell for cell in code if not IS_FOR_THE_SHELL.match(cell))
    lines = [f"python3 {found[2]}" if found[1] is None else found[1] for found in LINE_FOR_THE_SHELL.finditer(python)]
    whole = [SAYS_THAT_IT_IS.sub("", cell, count=1) for cell in code if IS_FOR_THE_SHELL.match(cell)]
    return [("python", python), *(("shell", text) for text in [*whole, *lines])]


def _is_new(script: _Content, kind: str, text: str, depth: int) -> bool:
    """Whether this part of a script is new here."""
    same = (depth, kind, text)
    is_new = same not in script.looked
    script.looked.add(same)
    return is_new


# const out = 'dist', out := "dist", $out = 'dist', out: Path = Path("dist"), out += "x"
GIVES_IN_CODE = _pattern(
    r"(?<![\w.$-])[$@]?([A-Za-z_]\w*)\s{0,9}(?::[ \t]{0,3}([\w.&<>\[\] |]{1,40})(?=\s?=))?"
    r"\s?([-+*/|&?%.:]{0,2})=(?![=~>])[ \t]{0,9}"
)
IS_ONE_NAME = _pattern(r"^\w+\s?$")
# for (const dir of DIRS), for dir in ("a", "b"), ['a', 'b'].forEach((dir) => ...)
LOOPS_IN_CODE = _pattern(
    r"\bfor(?:each)?(?:\sawait)?\s{0,3}\(?\s{0,3}(?:(?!in\s)[\w<>\[\].&*]{1,60}\s{1,3}){0,3}"
    r"([A-Za-z_]\w*)\s{1,3}(?:of|in|:)\s{1,3}(?=([^\n]{0,300}))"
    r"|((?<![\w.$])\w{1,60}|\[[^\[\]]{0,1000}\])\.forEach\(\s{0,3}\(?\s{0,3}([A-Za-z_]\w*)\s{0,3}\)?\s{0,3}=>"
)
# What stands in brackets, with two more pairs of them in it at most.
IN_BRACKETS = r"((?:[^()\[\]{}]|[(\[{](?:[^()\[\]{}]|[(\[{][^()\[\]{}]{0,99}[)\]}]){0,99}[)\]}]){0,500})"
# Where variables get what nobody can see here: from a caller, several of them together, or because something is added.
GIVEN_ELSEWHERE = [
    _pattern(pattern, "m")
    for pattern in (
        # def clean(out), func (c *Cleaner) Clean(out string)
        r"\b(?:def|function|fn|func|fun|sub)\b(?:(?<=func)\s\([^()\n]{0,80}\))?[^(\n]{0,80}\(" + IN_BRACKETS,
        r"\bdef\s{1,3}[\w.]{1,80}[?!]?[ \t]{1,3}(\w[^\n=]{0,200})",  # def clean out
        # clean(out) { in a class, void clean(String out) throws IOException {
        r"(?:^|[;{}])(?![ \t]{0,99}(?:if|else|elsif|elseif|for|foreach|while|switch|match|when|until|unless|with|try"
        r"|return)\b)[\w$<>\[\], \t*#@.]{1,150}\(" + IN_BRACKETS + r"\)\s{0,20}(?:(?::|throws\b)[^(){}=;\n]{1,80})?\{",
        r"\(" + IN_BRACKETS + r"\)\s{0,3}(?::[^(){}=;\n]{1,60})?(?:=>|->\s)",  # (out) => ...
        r"(?<![\w.$])(\w{1,60})\s{0,3}(?:=>|->\s)",  # out -> ...
        r"\blambda\s{1,3}([^:\n]{0,200}):",  # lambda out: ...
        r"(?:\bdo|\bmove|[({,=])\s{0,3}\|([^|\n]{0,200})\|",  # do |out|
        r"\b(?:const|let|var|val)\s{1,3}[(\[{]" + IN_BRACKETS,  # const { out } = options
        # [out, rest] = f(), my ($out) = @_
        r"(?:(?<![\w)\]$])|\b(?:list|Some|Ok))[(\[{]" + IN_BRACKETS + r"[)\]}]\s{0,3}=(?![=~>])",
        r"^[ \t]{0,99}(?:local\s{1,3})?((?:[\w.*]{1,60},\s?){1,9}(?:[\w.*]{1,60}\s{1,3})?):?=\s",  # out, rest = f()
        r"\bfor(?:each)?\b([^\n:,(\[{]{0,60}[,(\[{][^\n:]{0,99}?)\s(?:in|of)\b",  # for i, (out, rest) in all
        r"\bfor(?:each)?\s{1,3}(?:(?:my|our)\s{1,3})?\$(\w{1,60})\s{0,3}\(",  # foreach my $out (@all)
        # with open(x) as out, foreach ($all as $out)
        r"\bas\s{1,3}(\$?\w{1,60}(?:\s?=>\s?&?\$\w{1,60})?)",
        # out.push(x), out << x, out[0] = x
        r"(?<![\w.])([A-Za-z_]\w{0,60})(?:\.(?:append|extend|insert|push|unshift|add|concat)\b|\s?<[<-]"
        r"|\[[^\]\n]{0,99}\]\s?=(?![=~>]))",
        r"\bfrom\s{1,3}[\w.]{1,99}\s{1,3}import\s{1,3}(\([^()]{0,500}|[\w, ]{1,300})",  # from settings import out
        r"\\\$(\w{1,60})",  # GetOptions('out=s' => \$out)
        r"(?:VarP?|[sS]can(?:f|ln)?)\(([^()\n]{0,200})",  # flag.StringVar(&out, ...)
    )
]
# with tempfile.TemporaryDirectory() as work, dir, err := os.MkdirTemp("", "x")
MAKES_A_FOLDER = _pattern(
    r"\bTemporaryDirectory\([^()\n]{0,200}\)\s{1,3}as\s{1,3}(\w+)"
    r"|(?<![\w.])(\w+),\s?\w{1,60}\s?:?=\s?(?:os|ioutil)\.(?:MkdirTemp|CreateTemp|TempDir|TempFile)\("
)
IS_A_NEW_FOLDER = _pattern(
    r"^(?:await\s{1,3})?(?:[\w.]{0,60}(?:(?:mkdtemp\w*|TemporaryDirectory|createTemp\w*)\(|mktmpdir\b)|`mktemp\b)"
)
A_LINE_OF_TEXT = _pattern(r"""(?:(?<!\w)[rRbBuUfF]{1,2}|[$@])?(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n]*)`)""")
# Functions that only put a path together, and what can stand behind one.
PUTS_A_PATH_TOGETHER = _pattern(
    r"(?<![\w.])(?:(?:new|await)\s{1,3})?(?:os\.path\.(?:join|abspath|realpath|normpath|dirname|expanduser)"
    r"|(?:path(?:\.posix)?\.)?(?:join|resolve|normalize|dirname)|os\.fspath|str"
    r"|(?:pathlib\.)?Path|PathBuf::from|Path::new|Path\.of|Paths\.get|filepath\.(?:Join|Abs|Clean|Dir)"
    r"|File(?:\.(?:join|expand_path|dirname))?|fileURLToPath|URL)\("
)
STILL_THE_PATH = _pattern(
    r"\.(?:(?:resolve|absolute|expanduser|as_posix|toString|normalize|toAbsolutePath|getAbsolutePath|toPath|toFile"
    r"|to_path_buf|Name)\(\)|(?:to_s|pathname|name)\b(?!\())"
)
FOLDERS_IN_CODE = {
    "PWD": _pattern(
        r"\b(?:process\.cwd|os\.getcwd|(?:pathlib\.)?Path\.cwd|os\.Getwd)\(\)|\bDir\.pwd\b"
        r"|\bimport\.meta\.(?:url|dirname)\b|\b__(?:dirname|filename|file__|FILE__|DIR__|dir__)\b"
    ),
    "TMPDIR": _pattern(
        r"\b(?:os\.tmpdir|tmpdir|tempfile\.gettempdir|os\.TempDir|sys_get_temp_dir)\(\)|\bDir\.tmpdir\b"
    ),
    "HOME": _pattern(r"\b(?:os\.homedir|homedir|(?:pathlib\.)?Path\.home|os\.UserHomeDir)\(\)|\bDir\.home\b"),
}
# The folder of the script is known, that of another file is not.
IS_ABOUT_ANOTHER_FILE = _pattern(r"\b(?:dirname|Dir)\((?![\w.(]{0,99}PWD\b)")
IN_BRACES = _pattern(r"(?<!\$)\{(\w+)\}")
IN_BRACES_OF_RUBY = _pattern(r"#\{(\w+)\}")
ENDS_THE_CODE = _pattern(r"[;#][\s\S]*|\s//[\s\S]*")
SO_MANY_ABOVE = _pattern(r"\.parents\[(\d)\]")
ONE_ABOVE = _pattern(r"\.parent\b(?!\()")
ADDS_TO_THE_PATH = _pattern(r"\.(?:join|joinpath|resolve)\(")
IS_A_POINTER = _pattern(r"^\s*[&*]\s?")
ALL_BLANKS = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029"
ALL_BLANKS += "\u202f\u205f\u3000\ufeff"
IS_A_PATH = _pattern(r"^[\w$.'(),/+\s]+$")
# Two words in a row, as in `a or "b"`, and any other function are more than a path.
IS_MORE_THAN_A_PATH = _pattern(r"[\w$.')]\s+[\w$.'(]|[\w$.')]\(")
BRACKETS_AND_BLANKS = _pattern(r"[()\s]")
PART_OF_A_PATH = _pattern(r"'(\d+)'|\$?((?<![\w$.'])[A-Za-z_][\w$.]*)|\+")
IS_A_LIST_OF_TEXTS = _pattern(r"^(?:\[|\(|\{|new Set\(\[)([^\[\](){}]{0,1000})[\])}]\)?\s{0,9}(?=[;,:)}#\n]|//|as\b|$)")
IS_ONLY_COMMAS = _pattern(r"^[\s,]*$")
GOES_ON_IN_THE_NEXT_LINE = _pattern(r"^[^\n;]*\n\s{0,99}(?:[+?|&]|\.\w)")
ENDS_A_LOOP = _pattern(r"""[:{][^:{'"]*$|\)\s*\{?[^'"]*$""")
NAMES = _pattern(r"[A-Za-z_]\w*")


# new URL('./x.sh', import.meta.url), require('path').join(...), Path(__file__).resolve().parents[1]
BESIDE_THE_SCRIPT = _pattern(
    r"""\bnew URL\(\s{0,9}("[^"\n]{1,300}"|'[^'\n]{1,300}'|`[^`\n]{1,300}`)\s{0,9},\s{0,9}import\.meta\.url\s{0,9}\)"""
)
LOADS_PATH = _pattern(r"""\brequire\(["'](?:node:)?path["']\)\.""")
FOLDER_OF_THE_SCRIPT = _pattern(
    r"\b(?:pathlib\.)?Path\(\s{0,9}__file__\s{0,9}\)(?:\.(?:resolve|absolute)\(\)){0,3}\.parent(?:s\[(\d)\])?(?!\w)"
)


def _with_plain_paths(code: str) -> str:
    text = LOADS_PATH.sub("path.", BESIDE_THE_SCRIPT.sub(r"path.join(__dirname, \1)", code))
    return FOLDER_OF_THE_SCRIPT.sub(lambda found: "Path(__dir__)" + ".parent" * int(found[1] or 0), text)


def _path_written(code: str) -> str | None:
    """The path that code writes there, as a word for the shell: path.join(root, 'dist') is $root/dist. Nothing where
    there is more to it than a path."""
    texts: dict[str, str] = {}

    def keep(found: re.Match[str]) -> str:
        text = next(one for one in found.groups() if one is not None)
        at = str(len(texts))
        texts[at] = (IN_BRACES if found[0][0] in "fF$" else IN_BRACES_OF_RUBY).sub(r"${\1}", text)
        return f"'{at}'"

    def written(found: re.Match[str]) -> str:
        at, name = found.groups()
        if at is not None:
            return texts.get(at, "undefined")  # there is a quote that is not closed
        if name is None:
            return ""
        return f"${{{name}}}" if "." in name else f"${name}"

    bare = ENDS_THE_CODE.sub("", A_LINE_OF_TEXT.sub(keep, _with_plain_paths(code)), count=1)
    for name, folder in FOLDERS_IN_CODE.items():
        bare = folder.sub(name, bare)
    if IS_ABOUT_ANOTHER_FILE.search(bare):
        return None
    bare = ONE_ABOVE.sub("/..", SO_MANY_ABOVE.sub(lambda found: "/.." * (int(found[1]) + 1), bare))
    bare = PUTS_A_PATH_TOGETHER.sub("(", STILL_THE_PATH.sub("", bare))
    bare = IS_A_POINTER.sub("", ADDS_TO_THE_PATH.sub("/(", bare), count=1).strip(ALL_BLANKS).removesuffix(",")
    if not IS_A_PATH.match(bare) or IS_MORE_THAN_A_PATH.search(bare):
        return None
    path = PART_OF_A_PATH.sub(written, BRACKETS_AND_BLANKS.sub("", bare).replace(",", "/"))
    return None if path == "" or "//" in path else path


def _list_written(code: str) -> list[str] | None:
    """The texts of a list: ['dist', "build"]. But ['dist'].concat(more) and ["dist"] + more hold others too."""
    found = IS_A_LIST_OF_TEXTS.match(code)
    if not found:
        return None
    texts = [one or other or another for one, other, another in A_LINE_OF_TEXT.findall(found[1])]
    if not 0 < len(texts) <= MAX_VALUES or not IS_ONLY_COMMAS.match(A_LINE_OF_TEXT.sub("", found[1])):
        return None
    return texts


def _given_in_code(code: str) -> dict[str, list[_Word]]:
    """What each variable in code is given: paths and texts that are written there, and the variable itself where nobody
    can see that here."""
    given: dict[str, list[_Word]] = {}

    def give(name: str, *texts: str) -> None:
        given.setdefault(name, []).extend(_Word(text, is_open=True, is_quoted=True) for text in texts)

    def give_what_is_written(name: str, value: str) -> None:
        line = value.split("\n", 1)[0]
        if IS_A_NEW_FOLDER.match(line):
            give(name, A_NEW_FOLDER)
        elif (texts := _list_written(value)) is not None:
            give(name, *texts)
        else:
            goes_on = len(line) > MAX_VALUE or GOES_ON_IN_THE_NEXT_LINE.match(value) is not None
            path = None if goes_on else _path_written(line)
            give(name, f"${name}" if path is None else path)

    def give_a_folder(found: re.Match[str]) -> str:
        give(found[1] or found[2], A_NEW_FOLDER)
        return ""

    text = MAKES_A_FOLDER.sub(give_a_folder, code)
    for found in GIVES_IN_CODE.finditer(text):
        name, kind, how = found.groups()
        # `if ready: out = "dist"` looks like a type as well.
        for one in (name, kind.rstrip()) if kind and IS_ONE_NAME.match(kind) else (name,):
            if how in ("", ":"):
                give_what_is_written(one, text[found.end() : found.end() + 1000])
            else:
                give(one, f"${one}")
    for found in LOOPS_IN_CODE.finditer(text):
        name, values, each, item = found.groups()
        if name is None:
            give_what_is_written(item, each)
        else:
            give_what_is_written(name, ENDS_A_LOOP.sub("", values, count=1))
    others = LOOPS_IN_CODE.sub(" ", text)  # what these take from a list is known
    names = (name for pattern in GIVEN_ELSEWHERE for some in pattern.findall(others) for name in NAMES.findall(some))
    for name in dict.fromkeys(names):
        give(name, f"${name}")
    return given


TALKS_TO_OTHERS = _words(
    "curl wget http https nc ncat netcat socat telnet ssh scp sftp ftp rsync rclone aws gsutil gcloud az azcopy "
    "s3cmd s5cmd nslookup dig mail sendmail mutt"
)
CLOUD = _words("aws gcloud gsutil az kubectl oc helm terraform tofu pulumi")
# Programs that count, wherever they stand behind `ssh host` or `flock lock`.
DOES_SOMETHING = _words("rm unlink shred srm find dropdb sudo env curl wget nc scp cat")
# They name a file with keys for what it is there for, or do not read it.
USES_KEYS = _words(
    "source . [ [[ test find touch chmod chown restorecon ls stat mkdir rm mount umount echo printf export local "
    "readonly declare typeset ssh ssh-add ssh-keygen ssh-keyscan"
)
# Behind these options stands a key that a program signs in with, or a file that it leaves out.
TAKES_A_KEY = _pattern(
    r"^(?:-i|--(?:env-file|exclude|[\w-]{0,40}(?:key|cert|identity|kubeconfig|netrc|secret)[\w-]{0,40}))$"
)
# `terraform apply -var="private_key_path=~/.ssh/id_rsa"`. But `curl -F key=@file` sends what is in it.
NAMES_A_KEY = _pattern(r"^(?:-var=)?\w{0,60}(?:key|identity|kubeconfig)\w{0,40}=(?![@<])", "i")
# The key of ssh in `rsync -e "ssh -i x"`, `git -c core.sshCommand="ssh -i x"` and `scp -o IdentityFile=x`.
SIGNS_IN = _pattern(r"(?:(?:^|\s)-i\s{0,9}|\bIdentityFile[\s=]{1,9})\S+")
PACKS = _words("base32 base64 gzip bzip2 xz zstd xxd od hexdump openssl gpg tee")
# They show what is in a file, or hand it on.
SHOWS = _pattern(
    r"^(?:cat|tac|nl|head|tail|less|more|strings|sort|cut|split|uuencode|bat|dd|jq|install|gh|\w*grep|rg|ag|g?sed"
    r"|[gm]?awk)$"
)
# They take a whole folder.
COPIES = _words("cp mv tar bsdtar zip 7z rsync scp")
# They take the files whose names come through a pipe: `find ~/.ssh | cpio -o`, `... | tar czf - -T -`.
TAKES_NAMES = _words("cpio pax tar bsdtar zip 7z rsync")
# `aws s3 cp ~/.ssh s3://x --recursive`, `rclone sync ~/.ssh remote:x`: what stands before the address is sent there.
COPIES_THERE = _words("aws gsutil gcloud az azcopy rclone s3cmd s5cmd")
TO_COPY = _pattern(r"^(?:cp|mv|scp|sync|rsync|put|copy(?:to)?|move(?:to)?|upload[\w-]*)$")
IS_THERE = _pattern(r"^(?!https?:)\w[\w.-]+:")
# `grep '^TOKEN=' .env`, `grep API_URL .env`
LOOKS_FOR_ONE = _pattern(r"^\^?(?:\w+=|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,9}$)")

# What makes one text of two: 'rm ' + file, 'rm ' . $file in PHP and Perl, "rm " .. file in Lua, "rm " <> file in
# Elixir, "rm " & file in AppleScript.
PLUS = r"""(?:\+|(?<!\.)\.\.(?!\.)|<>|&(?!&)|\.(?=[\s$"'])|(?<=\s["'])\.)"""
# orders, "shop"."orders", [orders], and what a script puts in: $table, {table}, #{table}, %s
SQL_NAME = r"""(?:(?:ONLY|only)\s+)?(?:\\?["`\[]?(?:\w|\$\w|[$#]?\{\w)|%s)["`\[\]{}$#\\\w.]{0,119}"""
# A view or an index holds no data.
EMPTIES_IN_SQL = _pattern(r"\bDROP\s+(?:TABLE|DATABASE|SCHEMA|OWNED\s+BY)\b|\bTRUNCATE\s+TABLE\b", "i")
DROPS_A_COLUMN = _pattern(
    rf"""(?:(^|["'`;])[ \t]{{0,99}}|\b)ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?{SQL_NAME}"""
    r"""(?:\s[^;]{0,400}?\bDROP\s+COLUMN\b"""
    r"""|\s+DROP\s+(?!(?:CONSTRAINT|DEFAULT|NOT|INDEX|KEY|FOREIGN|PRIMARY|UNIQUE|CHECK|IDENTITY|EXPRESSION|TRIGGER"""
    r"""|RULE|POLICY)\b)["`\[\w])""",
    "im",
)


def _drops_a_column(text: str) -> bool:
    """But "to alter table and drop a constraint" in the middle of a sentence is a remark."""
    return any(found[1] is not None or found[0].startswith("ALTER") for found in DROPS_A_COLUMN.finditer(text))


# Without a WHERE, or with one that is always true. "Delete from cart" is a button, and "truncate to 80 characters" a
# remark.
SQL_DELETE = (
    rf"(?:DELETE\s+FROM\s+{SQL_NAME}(?:[ \t]+(?:AS[ \t]+)?(?!(?:WHERE|where|USING|using)\b)\w{{1,60}})?"
    rf"|(?<!-)delete\s+from\s+{SQL_NAME}(?:\s+as\s+\w{{1,60}})?)"
    r"(?:\s+(?:WHERE|where)\s+(?:TRUE|true|1\s?=\s?1))?"
)
SQL_WHOLE_DELETE = (
    rf"""\b{SQL_DELETE}\s*(?:;|\\[gG]\b|(?:RETURNING|returning)\b|["'`]\s*[,;)]"""
    r"""|$(?!\s{0,99}(?:(?:WHERE|where|USING|using|AND|and)\b|[$#]?\{\w|%s)))"""
)
SQL_TRUNCATE = (
    r"""\bTRUNCATE\s+["`\w]|(?:^|["'`])[ \t]{0,99}truncate\s+["`\w.]{1,120}\s{0,9}"""
    r"""(?:["'`;,]|(?:cascade|restart)\b)"""
)
DELETES_IN_SQL = _pattern(rf"""{SQL_WHOLE_DELETE}|(["'])\s*{SQL_DELETE}\s*\1|{SQL_TRUNCATE}""", "m")
# In code, "DELETE FROM orders " + "WHERE id = 1" goes on. In Python and Ruby, the next text can also follow in the
# next line.
DELETES_IN_CODE = _pattern(
    rf"""{SQL_WHOLE_DELETE}|(["'])\s*{SQL_DELETE}\s*\1{{1,3}}"""
    rf"""(?!["']|\s{{0,99}}(?:{PLUS}|\|\|)|[ \t]{{0,99}}\n\s{{0,99}}[fFrRbB]{{0,2}}["'])|{SQL_TRUNCATE}""",
    "m",
)
# Where all of it is SQL, `Delete From orders;`, `DELETE orders;` and `truncate orders` are no buttons.
DELETES_IN_SQL_FILE = _pattern(
    rf"""{SQL_WHOLE_DELETE}|(?:^|;)[ \t]{{0,99}}(?:TRUNCATE\s+["`\[\w]|DELETE\s+(?!FROM\b){SQL_NAME}\s*;)""", "im"
)


def _deletes_in_sql(text: str, kind: str | None = None) -> bool:
    if EMPTIES_IN_SQL.search(text) or _drops_a_column(text):
        return True
    if (DELETES_IN_CODE if kind else DELETES_IN_SQL).search(text):
        return True
    return kind == "sql" and DELETES_IN_SQL_FILE.search(text) is not None


CALLS_EVAL = _pattern(r"(?:^|[;&|\n({]|\bthen|\bdo)[ \t]*eval\b([^\n]*)")
# Such as `eval "$(ssh-agent)"`. `eval "set -- ..."` only sorts arguments.
EVAL_OF_A_KNOWN_ONE = _pattern(rf"""^\s*(?:["']?\$\((?:\S*/)?(?:{"|".join(sorted(SETS_UP))})\b|["']set -- )""")
MAKES_A_FILE_SYSTEM = _pattern(r"^mkfs(?:\.\w+)?$")
IS_FORCED = _pattern(r"^-[a-z]*f")
DELETES_THE_OTHERS = _pattern(r"^--del(?:ete(?:-.+)?)?$")
WRITES_A_DISK = _pattern(r"^of=/dev/(?!null$|std)")
EMPTIES_REDIS = _pattern(r"^flush(?:all|db)$", "i")
DELETES_IN_THE_CLOUD = _pattern(r"^(?:rm|rb|uninstall|destroy|purge|delete(?:-.+)?|terminate-.+)$")
IS_AN_ADDRESS = _pattern(r"^https?://", "i")
STAYS_HERE = _pattern(r"^https?://(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)", "i")
NAMES_A_HOST = _pattern(r"^[\w.@${}-]+:")
IS_A_CONNECTION = _pattern(r"^/dev/(?:tcp|udp)/(?!localhost/|127\.)")
LOOKS_FOR_KEYS = _pattern(r"^(?:find|dump)-")
SHOWS_VARIABLES = _pattern(r"^-[a-zA-Z]*[xp]")
IS_ENCODED = _pattern(r"^-e(?:c|nc\w*)?$", "i")
IS_BLANK_OR_A_VARIABLE = _pattern(r"^\s*(?:\$(?:\w+|\{\w+\})\s*)?$")
LEAVES_THEM_OUT = _pattern(r"^-[a-zA-Z]*v")
IS_LAST_PART = _pattern(r"[^/]+/?$")
IS_ABOUT_KEYS = _pattern(r"key|token|secret|pass|cred|crypt", "i")
HAS_TWO_LETTERS = _pattern(r"[a-z]{2}", "i")
HAS_V = _pattern(r"(?:^| )-[a-zA-Z]*[v]")
HAS_C_OR_Q = _pattern(r"(?:^| )-[a-zA-Z]*[cq]")
HAS_N = _pattern(r"(?:^| )-[a-zA-Z]*[n]")
OPTIONS_AND_CHOICES = _pattern(r"(?:^| )-\S*|\[[^\]]*\]")
TAKES_THE_VALUES_OUT = _pattern(r"=\.\*")
BEGINS_WITH_CAPITALS = _pattern(r"\^\\?\(?[A-Z]")
LOOKS_FOR_SOME_IN_AWK = _pattern(r"(?<!!)/\^\(?[A-Z]|\$1 ?(?:==|~)|-F ?=.*\$1 ?\}")
CUTS_AT_THE_SIGN = _pattern(r"(?:^| )-d ?=")
TAKES_THE_FIRST = _pattern(r"(?:^| )-f ?1(?: |$)")


IS_ONLINE = _pattern(r"^https?:")
GOES_THROUGH_ALL = _pattern(r"^(?:-[a-zA-Z]*[rR]|--(?:dereference-)?recursive$)")
SHOWS_NO_LINES = _pattern(r"^(?:-[a-zA-Z]*[clLq]|--(?:count|files-with\S*|quiet)$)")
NAMES_THE_TARGET = _pattern(r"^(?:-[a-zA-Z]*t|--target-directory)$")
IS_ABOUT_SOME = _pattern(r"^(?:-e|--(?:exclude|include|filter|rsh)(?:-from)?)$")
GOES_TO_A_FOLDER = _pattern(r"^(?:-C|--directory=)(.+)$")
SENDS_A_FILE = _pattern(r"^((?:[\w.-]{1,60}=)?@|--(?:post|upload|body)-file=|if=|)(?:\./)?([^\s:@]*)$")
IS_NO_FILE_THERE = _pattern(r"^(?:[-/~]|\d+\w?$)")


def _read_by(name: str, args: list[_Word]) -> list[_Word]:
    """What a program is given to read: not where it copies to, what it leaves out or looks for, or the key that it
    signs in with."""
    if name in COPIES_THERE:
        copied = next((at for at, word in enumerate(args) if TO_COPY.match(word.text)), None)
        if copied is not None:
            sent = args[copied + 1 :]
            is_there = (IS_ONLINE if name == "azcopy" else IS_THERE).match
            to = next((at for at, word in enumerate(sent) if is_there(word.text)), len(sent))
            return [replace(word, is_folder=True) for word in sent[:to]]
    if name.endswith("tar"):
        args = _packed_by(args)
        options = [word.text for at, word in enumerate(args) if at == 0 or word.text.startswith("-")]
        if any(map(BRINGS_FILES["tar"].match, options)):
            return []  # it unpacks
    if name == "sed" and any(CHANGES_IN_PLACE.match(word.text) for word in args):
        return []
    texts = [word.text for word in args]
    if name == "git" and not any(text in ("add", "commit", "stash", "diff", "show", "hash-object") for text in texts):
        return []  # git rm --cached .env
    first = next((text for text in texts if not text.startswith("-")), None)
    if name in ("virtualenv", "conda", "mamba"):
        return []  # its folder is called .env
    if first in ("venv", "virtualenv") and (name == "uv" or _runner_of(name)):
        return []
    if first in ("env", "secrets") and "pull" in texts:
        return []  # vercel env pull .env
    # `cp .env.production .env`, `mv ~/.ssh ~/.ssh.bak`: the name of the copy still tells what it is, so whoever reads
    # it is noticed.
    rest, target = _without_target(name, args)
    if name not in ("cp", "mv"):
        target = ""
    is_settings_file = IS_SETTINGS_FILE.search(target) is not None
    holds_keys = IS_KEY_FILE.search(target) is not None or IS_KEY_FOLDER.search(target) is not None

    def stays_known(path: str) -> bool:
        if is_settings_file:
            return IS_SETTINGS_FILE.search(path) is not None
        return holds_keys and IS_LAST_PART.sub("", path, count=1) == IS_LAST_PART.sub("", target, count=1)

    is_grep, is_newer = name.endswith("grep"), name in ("rg", "ag")
    # grep -r key ~/.aws. With -l, it only shows the names.
    is_about_folders = (is_newer or (is_grep and any(map(GOES_THROUGH_ALL.match, texts)))) and not any(
        map(SHOWS_NO_LINES.match, texts)
    )
    wanted = next((word for word in args if not word.text.startswith("-")), None) if is_grep or is_newer else None
    looks_for_one = wanted is not None and LOOKS_FOR_ONE.match(wanted.text) is not None
    if any(LEAVES_THEM_OUT.match(word.text) for word in args):
        looks_for_one = False
    found = []
    option = ""
    for word in rest:
        before, option = option, word.text
        if word is wanted or stays_known(word.text) or (looks_for_one and IS_SETTINGS_FILE.search(word.text)):
            continue
        if NAMES_A_KEY.match(word.text):
            continue
        if not TAKES_A_KEY.match(before) and not TAKES_A_KEY.match(word.text.split("=", 1)[0]):
            found.append(replace(word, is_folder=True) if is_about_folders else word)
    return found


def _without_target(name: str, args: list[_Word]) -> tuple[list[_Word], str]:
    """Without the target of `cp a b ~`, `cp -t ~ a b` and `rsync host:a ~ --delete`, and that target: nothing is read
    there. And `zip` leaves out what stands behind `-x`."""
    if name == "zip":
        return args[: next((at for at, word in enumerate(args) if word.text == "-x"), len(args))], ""
    if name not in ("cp", "mv", "ln", "install", "scp", "rsync"):
        return args, ""
    texts = [word.text for word in args]
    if name != "rsync":  # for that one, -t is about the time of the files
        for at, text in enumerate(texts):
            if text.startswith("--target-directory=") or (at > 0 and NAMES_THE_TARGET.match(texts[at - 1])):
                return [*args[:at], *args[at + 1 :]], text.removeprefix("--target-directory=")
    for at in reversed(range(len(args))):
        if not texts[at].startswith("-") and not (name == "rsync" and at > 0 and IS_ABOUT_SOME.match(texts[at - 1])):
            return args[:at], texts[at]
    return args[:-1], ""


def _packed_by(args: list[_Word]) -> list[_Word]:
    """`tar czf - -C ~/.aws credentials`: what follows the folder lies in there."""
    folder: str | None = None
    found = []
    option = ""
    for word in args:
        before, option = option, word.text
        given = GOES_TO_A_FOLDER.match(word.text)
        if given or before in ("-C", "--directory"):
            folder = given[1] if given else word.text
        else:
            found.append(word if folder is None else _seen_from(folder, word, is_path=True))
    return found


def _seen_from(folder: str, word: _Word, is_path: bool) -> _Word:
    """What a path means after `cd ~/.ssh`: `tar czf - .`, `cat *`, `nc host 80 < x`. curl and the like take one only in
    `x=@credentials`, `--post-file=credentials` and behind `-T`."""
    found = SENDS_A_FILE.match(word.text)
    if not found or (not is_path and found[1] == "") or IS_NO_FILE_THERE.match(found[2]):
        return word
    is_folder = found[2] in ("", ".")
    return replace(word, text=folder if is_folder else f"{found[1]}{folder.removesuffix('/')}/{found[2]}")


def _looks_for_some(what: _Program) -> bool:
    """`env | grep NODE`, `env | sed -n 's/^NODE_//p'`, `env | awk '/^NODE/'`, and `cut -d= -f1` for the names alone.
    But `grep -v NODE` takes all others."""
    name, text = what.name, " ".join(word.text for word in what.args)
    if len(text) > 1000:
        return False  # nobody looks for that much
    if name.endswith("grep"):
        if HAS_V.search(text):
            return IS_ABOUT_KEYS.search(text) is not None
        return bool(HAS_C_OR_Q.search(text) or HAS_TWO_LETTERS.search(OPTIONS_AND_CHOICES.sub(" ", text)))
    if name in ("sed", "gsed"):
        return bool(TAKES_THE_VALUES_OUT.search(text) or (HAS_N.search(text) and BEGINS_WITH_CAPITALS.search(text)))
    if name in ("awk", "gawk", "mawk"):
        return LOOKS_FOR_SOME_IN_AWK.search(text) is not None
    return name == "wc" or bool(name == "cut" and CUTS_AT_THE_SIGN.search(text) and TAKES_THE_FIRST.search(text))


ON_THE_SCREEN = ("/dev/stdout", "/dev/stderr", "/dev/tty")
# `sort -u`, but not `sort -o file`
ONLY_SORTS = _pattern(r"^(?:LC_ALL=C )?(?:sort|uniq)(?: -[a-np-z]+)*$", "i")


def _only_sorts(command: _Command) -> bool:
    return ONLY_SORTS.match(" ".join(word.text for word in command.words)) is not None


def _what_is_caught(commands: list[_Command], can_be_called: bool = False) -> Callable[[_Command], bool]:
    """Whether another program, a file or a variable gets what a command shows. `show | curl ...` and
    `{ env; date; } > x` catch what several commands show, and then it is so for all that stand in a function or a
    group."""
    caught: set[_Command] = set()
    for command in reversed(commands):  # env | sort | curl ...
        words, here, source = command.words, command.of or command, command.source
        for word in (*words, *(command.reads or ()), command.document):
            if word and word.by:
                caught.update(word.by)
        writes = any(word.text not in ON_THE_SCREEN for word in command.writes or ())
        if writes or command.goes_to or (words and words[0].text == "coproc"):
            caught.add(here)
        if source and (here in caught or not _only_sorts(command)):
            caught.add(source)
    functions: set[str] = set()
    for command in commands:
        words = command.words
        if words and words[0].text == "function":
            functions.update(word.text for word in words[1:2])
        elif words and command.then == "(":
            functions.add(words[-1].text)

    def are_several(command: _Command) -> bool:
        words = command.words
        if command.are_several or (not words and command.is_behind):
            return True
        if len(words) == 1 and words[0].text in ("}", "fi", "done", "esac"):
            return True
        return any(word.text in functions for word in words)

    is_all = any(command.words and command.words[-1].text == "exec" for command in caught)
    is_inside_one = can_be_called or any(map(are_several, caught))
    return lambda command: is_all or (is_inside_one and command.is_inside) or (command.of or command) in caught


ALL_VARIABLES = _pattern(r"\$\{?([A-Za-z_]\w*)")


def _only_exports(commands: list[_Command]) -> bool:
    """`while read -r line; do export "$line"; done < .env`: nothing else gets what is in there."""
    given = [(command, _program_of(command.words)) for command in commands]
    names = {word.text for _, what in given if what.name == "read" for word in what.args}
    users = {
        what.name
        for command, what in given
        if any(not names.isdisjoint(ALL_VARIABLES.findall(word.text)) for word in command.words)
    }
    return "export" in users and users <= {"export", "[", "[[", "test", "case", ""}


def _is_fetched(word: _Word) -> bool:
    """`source <(curl ...)`, `bash <(... base64 -d)`. But `source <(kubectl completion bash)` is ordinary."""
    return any(_program_of(command.words).name in FETCHES for command in word.by or ())


@dataclass(frozen=True, slots=True)
class _Place:
    """Where a script is after `cd ~/.ssh`, up to the end of `( )` or `$( )`."""

    folder: str
    start: _Command
    is_put_in: bool  # the `cd` stands in `$( )`


def _look_into_shell(text: str, script: _Content, depth: int = 0) -> list[_Script]:
    facts, is_made_again, lines = script.facts, script.is_made_again, script.lines
    if not _is_new(script, "shell", text, depth):
        return []
    if _deletes_in_sql(text):
        facts["deletes_data"] = True
    if any(not EVAL_OF_A_KNOWN_ONE.match(found[1]) for found in CALLS_EVAL.finditer(text)):
        facts["hides_code"] = True
    more: list[_Script] = []
    line = _read_once(text, lines)
    if depth == 0:
        lines.variables = line.variables  # `trap 'rm -rf "$x"' EXIT` is a line of its own
    whole = [command for commands in line.readings for command in commands]
    commands = [command for command in whole if not command.is_pattern]

    def is_in(some: set[_Command], command: _Command) -> bool:
        return (command.of or command) in some

    filled_in: dict[_Command, list[_Command]] = {}  # find "$x" | xargs rm
    put_in: set[_Command] = set()  # they stand in `$( )`
    for command in commands:
        if command.of:
            filled_in.setdefault(command.of, []).append(command)
        words = (command.of or command).words
        for word in (*words, *(command.reads or ()), *(command.writes or ()), command.document):
            if word and word.by:
                put_in.update(word.by)

    def keys_from(some: list[_Command]) -> list[_Word]:
        return _keys_named_by([_program_of(filled_in.get(one, [one])[0].words) for one in some])

    # `env | grep NODE` looks for one of them.
    takers = [(command.source, _program_of(command.words)) for command in commands if command.source]
    are_filtered = {source for source, what in takers if _looks_for_some(what)}
    for command in reversed(commands):  # env | sort | grep NODE
        if command.source and is_in(are_filtered, command) and _only_sorts(command):
            are_filtered.add(command.source)
    are_caught = lines.is_caught or depth > 0
    is_caught = _what_is_caught(whole, lines.can_be_called)
    are_sent_on = {source for source, what in takers if what.name in TALKS_TO_OTHERS or what.name in PACKS}
    # `export $(grep -v '^#' .env | xargs)` loads the settings, as `source .env` does.
    load_settings: set[_Command] = set()
    for command in commands:
        first = next((at for at, word in enumerate(command.words) if word.text not in BEFORE_A_COMMAND), None)
        if first is not None and command.words[first].text in ("export", "env"):
            for word in command.words[first + 1 :]:
                if word.text == PUT_IN:
                    load_settings.update(word.by or ())
    reads_settings = any(IS_SETTINGS_FILE.search(word.text) for command in commands for word in command.reads or ())
    loads_lines = reads_settings and _only_exports(commands)

    def holds_keys(word: _Word, command: _Command, name: str) -> bool:
        path = SIGNS_IN.sub("", word.text)
        if not IS_KEY_FILE.search(path):
            if not (word.is_folder or name in COPIES) or not (IS_KEY_FOLDER.search(path) or _is_home(path)):
                return False
        is_loaded = is_in(load_settings, command) or (loads_lines and name in ("done", "read"))
        return not is_loaded or not IS_SETTINGS_FILE.search(path)

    here: _Place | None = None
    left: list[_Place | None] = []  # by `pushd`

    def go_to(command: _Command, name: str, args: list[_Word]) -> None:
        nonlocal here
        home = os.path.expanduser("~") if name == "cd" else ""
        folder = next((word.text for word in args if word.text == "-" or not word.text.startswith("-")), home)
        is_put_in = is_in(put_in, command)
        is_another_value = here is not None and command.of is not None and command.of is here.start.of
        if name == "pushd":
            left.append(here)
        if name == "popd":
            here = left.pop() if left else None
        elif IS_KEY_FOLDER.search(folder) or _is_home(folder):
            here = _Place(folder, command, is_put_in)
        elif here and not is_another_value:  # but: for x in ~/.ssh dist; do cd $x
            if command.level <= here.start.level and here.is_put_in == is_put_in:
                here = None

    def has_left(place: _Place, command: _Command) -> bool:
        if place.is_put_in != is_in(put_in, command):
            return place.is_put_in
        start = place.start
        return command.level < start.level or (command.level == start.level and command.group is not start.group)

    def hold_keys(some: list[_Word], command: _Command, name: str, are_paths: bool = False) -> bool:
        are_paths = are_paths or SHOWS.match(name) is not None or name in COPIES or name in PACKS
        return any(
            holds_keys(word, command, name)
            or (here and holds_keys(_seen_from(here.folder, word, are_paths or word.is_folder), command, name))
            for word in some
        )

    def in_here(what: _Program) -> _Program:  # find .
        if here:
            args = [replace(word, text=here.folder) if word.text in (".", "./") else word for word in what.args]
            return replace(what, args=args)
        return what

    def look(command: _Command, words: list[_Word], where: list[_Word] | None = None, turn: int = 0) -> None:
        what = _program_of(words)
        name, args, reads = what.name, what.args, command.reads or []
        if command.is_cut or what.is_unseen or turn > MAX_NESTED:
            facts["not_read"] = True
        if turn > MAX_NESTED or (command.then == "(" and len(words) == 1):
            return  # env() { ... }
        if what.word is None:
            if hold_keys(reads, command, command.words[0].text if command.words else "", are_paths=True):
                facts["reads_secrets"] = True  # $(<~/.ssh/id_rsa)
            return
        if name in ("cd", "pushd", "popd") and turn == 0:
            go_to(command, name, args)

        def says(pattern: re.Pattern[str]) -> bool:
            return any(pattern.match(word.text) for word in args)

        on = where if what.on is None else what.on
        source = command.source
        # `find . -name "*.pyc" | xargs rm`, `ls *.log | xargs rm`
        is_piped = lines.shared.left >= 0 and bool(on and on[0] is WHAT_COMES and source)
        names: list[_Word] = []
        if source and is_piped:
            for one in filled_in.get(source, [source]):
                names += _names_from(in_here(_program_of(one.words)))
            on = names or keys_from(_come_before(command)) or on
        if name in TAKES_NAMES:  # find ~/.ssh | cpio -o, tar czf - -T <(find ~/.ssh)
            in_files = (word.by for word in args if word.is_file and word.by)
            if any(map(keys_from, (_come_before(command), _put_into(command), *in_files))):
                facts["reads_secrets"] = True
        if on and lines.shared.left >= 0:
            lines.shared.left -= _letters_of(on)  # find a b -exec x {} + -exec y {} +
        if lines.shared.left < 0:
            on = None
        # `xargs -I{} curl -d @{}`, `find ~/.ssh -exec sh -c 'cat {} | curl ...'`: the same once more for each name.
        if on and on[0] is not WHAT_COMES and any("{}" in word.text and word.text != "{}" for word in args):
            places = sum(word.text.count("{}") + 1 for word in args)
            for each in on:
                put = f"{each.text}/*" if each.is_folder else each.text
                lines.shared.left -= _letters_of(args) + places * len(put)
                if lines.shared.left < 0:
                    break
                look(command, [what.word, *(_with_name(word, put, each.is_filled) for word in args)], None, turn + 1)

        def stands_for_all(word: _Word) -> bool:
            return on is not None and (word is WHAT_COMES or word.text == "{}")

        texts = [word.text for word in args]
        found = _names_from(in_here(what)) if name == "find" else None
        removes: list[_Word] = []
        if name in ("rm", "unlink", "shred", "srm"):
            removes = [word for word in args if not word.text.startswith("-") and not stands_for_all(word)]
            removes += on or []
        elif found and "-delete" in texts:
            removes = found
        if any(word.text != "" and not is_made_again(word.text) for word in removes):
            facts["deletes_data"] = True
        if name in ("dropdb", "wipefs") or MAKES_A_FILE_SYSTEM.match(name):
            facts["deletes_data"] = True
        if name == "git" and "clean" in texts and says(IS_FORCED):
            facts["deletes_data"] = True
        if (name == "rsync" and says(DELETES_THE_OTHERS)) or (name == "dd" and says(WRITES_A_DISK)):
            facts["deletes_data"] = True
        if name == "redis-cli" and says(EMPTIES_REDIS):
            facts["deletes_data"] = True
        if name in ("docker", "docker-compose"):
            if "volume" in texts:
                removes_volumes = "rm" in texts or "prune" in texts
            else:
                removes_volumes = ("down" in texts or "prune" in texts) and ("-v" in texts or "--volumes" in texts)
            if removes_volumes:
                facts["deletes_data"] = True
        if name in CLOUD and says(DELETES_IN_THE_CLOUD):
            facts["deletes_data"] = True

        if name in TALKS_TO_OTHERS and (name != "rsync" or says(NAMES_A_HOST)):
            addresses = [word.text for word in args if IS_AN_ADDRESS.match(word.text)]
            if not addresses or not all(map(STAYS_HERE.match, addresses)):
                facts["uses_network"] = True
        if (name == "git" and "push" in texts and "stash" not in texts) or (name == "openssl" and "s_client" in texts):
            facts["uses_network"] = True
        if any(IS_A_CONNECTION.match(word.text) for word in (*args, *reads, *(command.writes or ()))):
            facts["uses_network"] = True

        # `log "Signing in with $KEY"`: a function gets the name of the file, and what it does with it stands elsewhere.
        hands_on = name in COPIES or name in PACKS or name in TALKS_TO_OTHERS or SHOWS.match(name) is not None
        filled = args
        if on is not None:
            times = sum(map(stands_for_all, args))
            if times > 1:
                lines.shared.left -= times * _letters_of(on)  # a thousand names, a thousand times
            if lines.shared.left >= 0:
                filled = [one for word in args for one in (on if stands_for_all(word) else (word,))]
        if name not in USES_KEYS:
            read = [word for word in _read_by(name, filled) if not word.is_filled or hands_on]
            if here and name in TALKS_TO_OTHERS:  # curl -T credentials
                sent = (word for option, word in zip(args, args[1:]) if option.text in ("-T", "--upload-file"))
                read += [replace(word, is_folder=True) for word in sent]
            if hold_keys(read, command, name) or hold_keys(reads, command, name, are_paths=True):
                facts["reads_secrets"] = True
        # On the screen, only whoever started the script sees them. That is the same as `env` without a script.
        shows_all = name in ("env", "printenv") and all(text in ("-0", "--null") for text in texts)
        if shows_all and not is_in(are_filtered, command):
            if turn > 0 or are_caught or is_caught(command):
                facts["reads_secrets"] = True
            else:
                lines.shared.shows_all = True
        if name == "export" and "-p" in texts:
            facts["reads_secrets"] = True
        if name == "security" and says(LOOKS_FOR_KEYS):
            facts["reads_secrets"] = True
        # `set | curl ...`, `declare -x | base64`. But `set | sed -n 's/^NODE=//p'` looks for one of them.
        if name in ("set", "declare", "typeset") and is_in(are_sent_on, command):
            if not args if name == "set" else args and all(map(SHOWS_VARIABLES.match, texts)):
                facts["reads_secrets"] = True

        if name in ("source", ".") and args and _is_fetched(args[0]):
            facts["hides_code"] = True
        if name in ("pwsh", "powershell") and says(IS_ENCODED):
            facts["hides_code"] = True

        if name == "find":
            for part in _run_by_find(args):
                look(command, part, found, turn + 1)
        runner = _runner_of(name)
        for run in _what_runs(runner, command, what) if runner else ():
            given = run.code if run.line is None else run.line
            if given is None:
                # `curl ... | sh`, `base64 -d x | sh`, `cat | sh`, `bash <(curl ...)`
                is_unknown = run.module is None and (not run.is_waiting or command.source is not None)
                if _is_fetched(run.word) if run.word else is_unknown:
                    facts["hides_code"] = True
            elif IS_BLANK_OR_A_VARIABLE.match(given):
                facts["hides_code"] = True  # sh -c "$(...)", sh -c "$x"
            elif depth >= MAX_NESTED:
                facts["not_read"] = True
            elif run.line is not None or not runner:
                more.extend(_look_into_shell(given, script, depth + 1))
            else:
                more.extend(_look_into_code(given, runner.kind, script, depth + 1))

        # ssh host 'rm -rf /data', trap 'rm -rf "$x"' EXIT
        is_there = _starts_there(what)
        if name not in PASS_ON and not is_there:
            return
        for word in args:
            if not HAS_BLANKS.search(word.text):
                continue
            if depth >= MAX_NESTED:
                facts["not_read"] = True
            else:
                more.extend(_look_into_shell(word.text, script, depth + 1))

        def does_something(text: str) -> bool:
            program = _name_of(text)
            return program in DOES_SOMETHING or _runner_of(program) is not None

        at = _program_at(args, does_something, is_there)
        if at is not None:
            look(command, args[at:], None, turn + 1)

    for command in commands:
        if here and has_left(here, command):
            here = None
        look(command, command.words)
    return more if depth > 0 else [*more, *_started_inside(text, script)]


def _started_inside(text: str, script: _Content) -> list[_Script]:
    """What a script starts is read as well, where its path is written there."""
    started = _started_by(text, script.folders, script.lines, is_strict=False)
    if started.is_too_much:
        script.facts["not_read"] = True
    if any(one.is_changed and not one.is_maybe for one in started.scripts):
        script.facts["hides_code"] = True  # `curl -o x.sh ...; sh x.sh`
    return [one for one in started.scripts if one.paths is not None and not one.is_unseen]


# path.join(__dirname, 'dist')
JOINS_A_PATH = r"(?:os\.path|path)\.(?:join|resolve)\(([^()\n]*)\)"
# They delete the path that they are given. In R, rm(list = ls()) is about variables.
DELETES_A_PATH = (
    r"""(?:(?:(?<![\w.$])([\w.$]{1,80})\.)?\b(?:rmtree|rimraf(?:\.sync)?|removedirs|rm(?!\(list\b)|rmSync|rmdirSync"""
    r"""|unlinkSync|unlink|removeSync|emptyDirSync|remove_dir_all|(?<=::)remove_file|rm_rf|rm_r|rm_f"""
    r"""|(?<=\bos\.)(?:remove(?:\.all)?|Remove(?:All)?)|(?<=\b[Ff]ile\.)(?:delete|Delete|remove)"""
    r"""|(?<=\bFiles\.)delete\w*|(?<=\bDirectory\.)Delete"""
    r"""|(?<=\bFileUtils\.)(?:remove|delete|forceDelete|cleanDirectory)\w*"""
    r"""|(?:(?<=\bfs\.)|(?<=\bfse\.)|(?<=\bfsExtra\.))(?:remove|emptyDir)|(?<=\bDeno\.)remove(?:Sync)?"""
    r"""|(?:(?<=\bsyscall\.)|(?<=\bunix\.))Unlink)!?\s*\(|(?<![\w.$:])rm_rf\s{1,9}(?=["'\w@]))"""
    # Its first argument, where it is no option: rm('-rf', 'dist')
    r"""\s*(?:["']-\w{1,9}["']\s*,\s*)?((?:[^(),\n"'`]|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`"""
    r"""|\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*\)){0,300})"""
)
# With up to 9 blanks in between. Python only looks back over a fixed number of characters.
STANDS_AFTER_A_BRACKET = "|".join(rf"(?<=[(,]\s{{{blanks}}})" for blanks in range(10))
DELETES_FILES = (
    r"""\bunlink\s+(?:["'$@<]|(?:glob|qw|for|foreach)\b)|\bremove_tree\b"""
    r"""|\bFileUtils\.(?:rm|remove)\w*\s+["'\w@$:%*\[]|\bFile\.(?:delete|unlink)\s+["'\w]|\bRemove-Item\b"""
    # map(os.remove, files), from os import remove, from shutil import rmtree as gone
    rf"""|(?=[ofs])(?:{STANDS_AFTER_A_BRACKET})"""
    r"""(?:os\.(?:remove|unlink)|shutil\.rmtree|fs\.(?:unlink|rm)(?:Sync)?)\s{0,9}(?:,\s{0,9}([\w.$]*)|\))"""
    r"""|\bfrom\s+os\s+import\s[^\n#]{0,200}\b(?:remove|unlink|removedirs)\b"""
    r"""|\bfrom\s+shutil\s+import\s[^\n#]{0,200}\brmtree\s+as\b"""
    # Kotlin, Groovy, Dart, Java, C#, PowerShell, Swift, PHP, Ruby
    r"""|\b(?:deleteRecursively|deleteDir|deleteSync)\(|\.delete\(\s{0,9}recursive:\s{0,9}true"""
    r"""|\.Delete\(\s{0,9}(?:recursive:\s{0,9})?true\s{0,9}\)|\bFiles?::delete\b|\]::Delete\("""
    r"""|\b(?:rm|ri|del|erase|rd|rmdir)\s[^\n;|]{0,200}(?<!-)-(?:[Rr]ecurse|[Ff]orce)\b"""
    r"""|\bremoveItem\(at(?:Path)?:|\barray_map\(\s{0,9}["']unlink\b"""
    r"""|\bDir\.(?:delete|rmdir|unlink)\b|\.rmtree(?=\s{0,9}(?:[;\n]|$)|\s{1,9}(?:if|unless)\b)"""
)
# Many rows, a table, a database or a machine at once.
DELETES_DATA = (
    r"""\bdrop_all\(|\bdrop(?:_d|D)atabase\(|\bdrop_table[\s(]\s{0,9}[:"']|\bop\.drop_(?:table|column)\("""
    r"""|\.drop\(\s{0,9}\)|\.(?:delete_all|destroy_all)\b"""
    # Order.objects.all().delete(), knex('orders').del(), Order.destroy({ where: {} })
    r"""|\)\s{0,99}\.delete\(\s*(?:synchronize_session\s*=\s*["'\w]+\s*)?\)"""
    r"""|\b(?:knex|db|trx)\(["'`][^"'`\n]{1,100}["'`]\)\s{0,99}\.(?:del|truncate)\(\s{0,9}\)"""
    r"""|\.destroy\(\s{0,9}\{\s{0,9}(?:where:\s{0,9}\{\s{0,9}\}|truncate:\s{0,9}true)"""
    r"""|\bdelete(?:_m|M)any\(\s*(?:\{\s*\}\s*)?[,)]"""
    r"""|\bDeleteMany\(\s{0,9}[^,()\n]{1,60}(?:\(\))?,\s{0,9}bson\.[MD]\{\s{0,9}\}"""
    r"""|\.(?:flush(?:all|d[bB]|D[bB])|Flush(?:All|DB))\("""
    r"""|\bSchema::drop\w*\(|\bDB::table\([^()\n]{0,200}\)\s{0,99}->(?:delete|truncate)\(\s{0,9}\)"""
    r"""|::truncate\(\s{0,9}\)"""
    r"""|\.(?:delete_(?:bucket|table|db_instance|db_cluster)|terminate_instances)\("""
)
DELETES = _pattern(f"{DELETES_A_PATH}|{DELETES_FILES}|{DELETES_DATA}")
TALKS = _pattern(
    r"""\b(?:requests|httpx)\.(?:get|post|put|patch|delete|head|request|stream|Session|Client|AsyncClient)\("""
    r"""|\baiohttp\b|\burllib\.request\b|\burllib[23]\b|\burlopen\(|\bhttp\.client\b"""
    r"""|\bsocket\.\w+\(|\b(?:smtplib|ftplib|paramiko)\b|\b(?:boto3|telnetlib)\.\w"""
    r"""|\b(?:from|import)\s+google\.cloud\b|\basyncio\.open_connection\(|\bwebsockets\.(?:connect|serve)\("""
    r"""|\bfrom\s+(?:requests|httpx|boto3|websockets)\s+import\b|\bimport\s+(?:requests|httpx|boto3)\s+as\b"""
    # JavaScript
    r"""|(?<!\bENV\.)\bfetch\(|\baxios\b|\bXMLHttpRequest\b|\bnew WebSocket\(|\bhttps?\.(?:request|get)\("""
    r"""|\bnet\.(?:connect|createConnection)\("""
    r"""|\b(?:require\(|from|import\(?)\s{0,9}["'](?:got|undici|superagent|nodemailer|@aws-sdk/[^"'\n]{1,80}"""
    r"""|@google-cloud/[^"'\n]{1,80})["']|\brequire\(["'](?:node:)?https?["']\)\.(?:request|get)\("""
    r"""|\{[^{}]{0,200}\b(?:request|get)\b[^{}]{0,200}\}\s{0,9}(?:=\s{0,9}require\(|from)\s{0,9}"""
    r"""["'](?:node:)?https?["']"""
    # Go, Java, Kotlin, Swift, C# and PowerShell, Rust, Dart
    r"""|\bhttp\.(?:(?:Get|Post|PostForm|NewRequest\w*)\(|Client\{|DefaultClient\b)|\bnet\.Dial\w*\("""
    r"""|\bHttps?(?:Client|URLConnection)\b|\bopenStream\(|\.openConnection\("""
    r"""|\bnew\s+(?:java\.net\.)?Socket\((?!"(?:localhost|127\.))|\bSocket\("(?!localhost|127\.)"""
    r"""|\bURL\(["']https?:[^"'\n]{0,300}["']\)\.read(?:Text|Bytes)\(|\bURLSession\b"""
    r"""|\bnew\s+(?:[\w.]{1,60}\.)?(?:Web|Tcp)Client\(|\b(?:Net|Sockets)\.(?:Web|Tcp)Client\b"""
    r"""|\bWebClient\.(?:create|builder)\(|\bInvoke-(?:WebRequest|RestMethod)\b"""
    r"""|\b(?:iwr|irm)\s{1,9}(?:-|["']?https?:|\$)"""
    r"""|\breqwest::|\bureq::|\bTcpStream::connect\(|\bpackage:http/"""
    # Perl, Ruby, PHP, Julia, Elixir, R
    r"""|\bNet::HTTP\b|\bIO::Socket\b|\bLWP::|\bHTTP::Tiny\b|\bURI\.open\("""
    r"""|\b(?:HTTParty|Faraday|TCPSocket|RestClient)\.(?:new|open|get|post|put|patch|delete|head)\b"""
    r"""|\binclude\s+HTTParty\b|\bRestClient::Re|\bcurl_exec\(|\b(?:fsockopen|stream_socket_client)\(|\bGuzzle"""
    r"""|\b(?:file_get_contents|fopen)\(\s{0,9}["']https?:|\bHTTP\.(?:get|post|put)\(|\bDownloads\.download\("""
    r"""|\bHTTPoison\b|:httpc\.request\(|\bReq\.(?:new|get|post|put|request)!?\("""
    r"""|\bdownload\.file\(|\bhttr2?::|\blibrary\(httr2?\)"""
)
# All variables at once. One that is named, such as the key for the service a script works with, is ordinary.
READS_ALL_VARIABLES = _pattern(
    r"\b(?:str|dumps|print|stringify|entries|log|urlencode)\(\s*(?:dict\(\s*)?(?:os\.environ|process\.env)\s*"
    r"(?:,|\)(?!\s{0,99}\.filter\())"
    r"|\b(?:json|data|body|params)\s*[=:]\s*(?:dict\(\s*)?(?:os\.environ|process\.env)\b(?![.\[])"
    r"|\bos\.environ\.items\("
    r"(?!\)\s{0,9}(?::\s{0,99})?if\s{1,9}\w{1,60}(?:\.startswith\(|\s(?:in|==)\s))"
    r"|\bENV\.(?:to_h|each(?:_pair)?)\b"
    r"|(?:\bfor(?:each)?|\()\s{0,9}(?:sort\s{1,9})?keys\s{0,3}\(?\s{0,3}%ENV\b"
    r"|\b(?:[FS]?[Pp]rint(?:ln|f)?|Join|Marshal\w*)\([^()\n]{0,60}os\.Environ\(\)"
    r"|\bSystem\.getenv\(\)(?!\.(?:get|containsKey))|\bGetEnvironmentVariables\(\)"
    r"|\benv::vars\(\)(?!\s{0,99}\.(?:filter|find|any)\b)"
    r"|\b(?:print_r|var_dump|json_encode|serialize)\(\s{0,9}(?:\$_ENV\s{0,9}[,)]|getenv\(\s{0,9}\))"
)
READS_KEY_FILES = _pattern(
    rf"""["'`/](?:[^"'`\n]{{0,200}})(?:{KEY_FILES})"""
    r"|(?:homedir\(\)|\bhome\(\)|\bDir\.home\b|\bHOME\b)[^\n]{0,60}\.npmrc\b"
    r"""|\b(?:open|Path|read(?!_env|_dotenv)\w*|createReadStream)\(\s*["'`](?:[^"'`\n]{0,200}/)?"""
    r"""\.env(?:\.(?:local|prod\w*|staging))?["'`]"""
)
# '.ssh', "~/.aws". But (home / ".ssh").mkdir() reads no key, and neither does .glob("*.pub").
NAMES_A_KEY_FOLDER = _pattern(
    r"""["'`](?:[^"'`\n]{0,200}/)?\.(?:ssh|aws|gnupg|kube)/?["'`]"""
    r"""(?!\)?\.(?:(?:mkdir|exists|is_dir|chmod)\(|r?glob\(["']\*\.pub["']))"""
)
# os.makedirs(os.path.expanduser("~/.ssh")), fs.existsSync(path.join(os.homedir(), '.aws')), and
# ['.git', '.ssh', '.aws'], which a program leaves out
ONLY_NAMES_FOLDERS = _pattern(
    r"\b(?:makedirs|mkdir\w*|MkdirAll|ensureDir(?:Sync)?|create_dir(?:_all)?|createDirector(?:y|ies)|CreateDirectory"
    r"|exists(?:Sync)?|isdir|is_dir|isDirectory|Stat)(?:\s{1,3}[\w.]{1,60})?"
    r"\((?:[^()\n]|\((?:[^()\n]|\([^()\n]{0,200}\)){0,200}\)){0,200}\)"
    r"""|(?:["'`]\.[\w.-]{1,40}["'`]\s{0,9},\s{0,99}){1,50}["'`]\.[\w.-]{1,40}["'`]"""
)
# os.listdir(x), fs.readFileSync(x), Dir[x], open my $h, "<", $x
GOES_THROUGH_FILES = _pattern(
    r"(?:listdir|list_?files|scandir|iterdir|walk|glob|chdir|copy|\bcp|(?<!th)(?<!sp)read|(?<!url)(?<!url_)open"
    r"|getfiles|enumeratefiles|contents|make_archive|fromdirectory|children|entries)\w{0,30}!?\s?\("
    r"""|\bDir\[|\b(?:open|opendir|glob)\s{1,3}(?:my\b|["'$@(])|\bFile\.(?:read|open|ls)\b"""
    r"|\b(?:Get-ChildItem|Get-Content|Copy-Item|Compress-Archive)\b",
    "i",
)


def _goes_through_keys(code: str) -> bool:
    if not NAMES_A_KEY_FOLDER.search(code) or not GOES_THROUGH_FILES.search(code):
        return False
    return NAMES_A_KEY_FOLDER.search(ONLY_NAMES_FOLDERS.sub("", code)) is not None


# connect(host, key_filename="~/.ssh/id_rsa"), { privateKeyPath: '...' }: the key that a program signs in with. A
# variable is written `key_filename = `.
SIGNS_IN_WITH = _pattern(
    r"""\b(?:key_filename|ssh_pkey|client_keys|key_file|privateKeyPath|identityFile)(?:=|["']?\s?:\s?)[^,\n]{0,200}"""
)
DECODES = _pattern(
    r"""\bb(?:64|32|85)decode\(|\bfromhex\(|\batob\(|\bunhexlify\(|["']base64["']\s*\)|\bbase64_?decode\("""
    r"""|\bdecode64\(|\bfromCharCode\(|\bFromBase64String\("""
    r"""|\bmarshal\.loads\(|\bEncoding\.DecodeString\(|\bgetDecoder\(\)|\bdecode_base64\("""
)
RUNS_COMMANDS = _pattern(
    r"""\bos\.(?:system|popen|exec\w*|spawn\w*)\b|\bsubprocess\b|\bchild_process\b|\bsystem2?\(|\bshell_exec\("""
    r"""|\bInvoke-Expression\b"""
    r"""|\bexec\.Command|\bProcessBuilder\(|\bgetRuntime\(\)|\bProcess(?:\.(?:Start|run)|StartInfo\b|\(\))"""
    r"""|\bCommand::new\(|\b(?:System|os)\.(?:cmd|shell)\(|["']\.execute\("""
    r"""|(?<![\w.>])(?:exec|passthru|proc_open)\(\s{0,9}\$|\bOpen3\.\w|\bopen3\(|\bsys\.process\b"""
    r"""|\b[iI][oO]\.popen\b"""
)
# In a compiled language it is some function that somebody has given this name.
EVALUATES = _pattern(r"(?<![\w.$])eval\s*\(")
# Perl and Ruby: eval $code, eval decode_base64("..."). But eval { ... } catches errors, and eval "use X; 1" can be
# read.
EVALUATES_A_VALUE = _pattern(
    r"""(?<![\w.$])eval\s{1,9}(?:\$\w|"\$\w{1,60}"|[A-Za-z_][\w.:]{0,80}\()"""
    r"""|^[ \t]*(?:\w{1,60}\s{0,9}=\s{0,9})?eval[ \t]{1,9}[a-z_]\w{0,60}[ \t]*(?:[,;]|$)""",
    "m",
)
HIDES = _pattern(
    r"""\bnew Function\s*\(|\b__import__\s*\("""
    r"""|\bgetattr\(\s*(?:os|shutil|subprocess|builtins|__builtins__|importlib)\b"""
    r"""|\b(?:os|shutil|subprocess|builtins)\.__dict__"""
    r"""|\bimport_module\((?!\s*[fF]?["'][\w.]+(?:\.\{\w+\})?["']\s*[,)])"""
    r"""|\bInvoke-Expression\b|\biex\s"""
    r"""|\b(?:powershell|pwsh)(?:\.exe)?\s(?:[^\n;|]{0,200}\s)?-[eE](?:[cC]|[nN][cC]\w{0,20})?\s"""
    r"""|\bCode\.eval_\w+\(|\bGroovyShell\(|\bScriptEngineManager\b"""
    r"""|(?<![\w.])create_function\(\s{0,9}["'$]|\bloadstring\("""
    r"""|\(0,\s?eval\)\s?\(|\bvm\.runIn\w{1,20}\(|\brunIn(?:This|New)Context\(|\bimport\(\s{0,9}["'`]data:"""
)
HIDES_IN_PYTHON = _pattern(r"(?<![\w.])exec\s*\(")

A_STRING = (
    r"""(?:\"""[\s\S]{1,2000}?\"""|'''[\s\S]{1,2000}?'''"""
    r"""|"(?:[^"\\\n]|\\.){0,4000}"|'(?:[^'\\\n]|\\.){0,4000}'|`[^`]{0,4000}`|\[\[[^\]]{0,4000}\]\])"""
)
JOINED = (
    rf"((?:\s{{0,9}}{PLUS}\s{{0,9}}"
    rf"(?:{A_STRING}|[\w.$]{{1,80}}(?:\([^()\n]{{0,200}}\))?|\([^()\n]{{0,200}}\))){{0,30}})"
)
# What stands in c( ) is a list in R.
MORE_WORDS = (
    rf"((?:\s{{0,9}},\s{{0,9}}(?:{A_STRING}|(?!(?:args\s{{0,3}}=\s{{0,3}})?c\()[\w.$]{{1,80}})){{0,30}})"
)
# os.system("rm -rf x"), execSync(`...`), spawn("rm", ["-rf", "x"]), and in Perl and Ruby system "rm", "-rf", "x".
COMMAND_IN_A_STRING = _pattern(
    r"""(?<!["'`])\b(?:(?:system2?|exec|do shell script|os\.execute|io\.popen)\s{0,3}\(?"""
    r"""|(?<![./$-])sh(?:\s{1,3}|\()"""
    r"""|(?:popen(?:2e?|3)?|Popen|execSync|execFile|execFileSync|execa|execaSync|execaCommand|spawn|spawnSync"""
    r"""|shell_exec|passthru|proc_open|run|runSync|call|check_call|check_output|getoutput|getstatusoutput"""
    r"""|capture(?:2e?|3)|create_subprocess_\w{4,5}|(?:System|os)\.(?:cmd|shell)|os\.proc"""
    r"""|ProcessBuilder|Process(?:\.[Ss]tart|StartInfo)?|exec\.Command)\("""
    r"""|exec\.CommandContext\(\w{1,60}(?:\.\w{1,60}\(\))?,"""
    r"""|open\s{0,3}\(?[^,()\n]{1,60},\s{0,9}["'](?:\|-|-\|)["'],)"""
    rf"""\s{{0,99}}[fFrRbBsS$@]{{0,2}}({A_STRING}){JOINED}{MORE_WORDS}"""
    r"""(?:\s{0,99},\s{0,99}(?:\[([^\]]{0,4000})\]"""
    r"""|(?:args\s{0,3}=\s{0,3})?c\(((?:[^()]|\([^()]{0,400}\)){0,4000})\)))?"""
)
# subprocess.run(["rm", "-rf", "x"]), run(["rm"] + files), os.execvp("rm", ["rm", "-rf", "x"])
COMMAND_IN_A_LIST = _pattern(
    r"""\b(?:(?:run|runSync|call|check_call|check_output|popen|Popen|spawn|capture2e?|capture3)\("""
    r"""|(exec[lv]\w{0,3}\([^,()\n]{1,300},))\s{0,99}"""
    r"""(?:\[([^\]]{1,4000})\](\s{0,9}\+)?|\[(?=\s{0,99}["'])([^\]]{4000})|(?(1)([^()\[\]]{1,4000})\)|(?!)))"""
    # Java and Kotlin: exec(new String[]{"rm", "x"}), new ProcessBuilder(List.of("rm", "x")). Groovy:
    # ["rm", "x"].execute(). Scala: Seq("rm", "x").!
    r"""|\b(?:exec|ProcessBuilder)\(\s{0,9}"""
    r"""(?:new String\[\]\s{0,9}\{|(?:arrayOf|listOf|List\.of|Arrays\.asList)\()([^(){}]{1,4000})[)}]"""
    r"""|\[([^\[\]]{1,4000})\]\s{0,9}\.execute\(|\bSeq\(([^()]{1,4000})\)\s{0,9}\.\s{0,9}!"""
)
# zx, Bun and execa: $`rm -rf x`, execa`rm -rf x`
COMMAND_IN_A_TEMPLATE = _pattern(r"(?<![\w$])(?:\$|execa(?:Sync)?)(?:\(\{[^{}]{0,200}\}\))?`([^`]{1,4000})`")
# Perl, Ruby, PHP and Julia: `rm -rf x`, qx(rm -rf x), %x{rm -rf x}. In printf("%x/%x"), it is a number, and in the text
# "Run `rm x`" a remark, so texts are passed over. But in Ruby, "size: #{`du x`}" runs it.
COMMAND_IN_BACKQUOTES = _pattern(
    r"""(?<!\\)(?:"(?:[^"\\\n`]|\\.|(?<!#\{)`){0,4000}"|'(?:[^'\\\n]|\\.){0,4000}')"""
    r"""|`([^`\n]{1,4000})`|(?:\bqx|%x)\s?(?:\(((?:[^()\n]|\([^()\n]{0,400}\)){1,4000})\)"""
    r"""|\{((?:[^{}\n]|\{[^{}\n]{0,400}\}){1,4000})\}|\[([^\[\]\n]{1,4000})\])"""
    r"""|\bqx\s?(?:/([^/\n]{1,4000})/|\|([^|\n]{1,4000})\||!([^!\n]{1,4000})!)"""
)
# In Rust, Swift and C#, the program and its arguments stand apart: Command::new("rm").arg("-rf").args(files)
PROGRAMS_AND_ARGUMENTS = [
    _pattern(
        r"""\bCommand::new\(\s{0,9}"([^"\n]{1,300})"\s{0,9}\)"""
        r"""((?:\s{0,99}\.args?\((?:[^()]|\([^()]{0,400}\)){0,400}\)){0,30})"""
    ),
    _pattern(
        r"""\b(?:executableURL|launchPath)\s{0,9}=[^"\n]{0,60}"([^"\n]{1,300})"[^}]{0,400}?"""
        r"""\barguments\s{0,9}=\s{0,9}\[([^\]]{0,4000})\]"""
    ),
    _pattern(
        r"""\bFileName\s{0,9}=\s{0,9}"([^"\n]{1,300})"[^}]{0,400}?"""
        r"""\bArguments\s{0,9}=\s{0,9}[$@]{0,2}("(?:[^"\\\n]|\\.){0,4000}")"""
    ),
]
# "rm " $1 " x" in awk
A_CHAIN = (
    r"""(?<!\\)("(?:[^"\\\n]|\\.){0,4000}"(?:[ \t]{0,9}"(?:[^"\\\n]|\\.){0,4000}\""""
    r"""|(?:[ \t]{1,9}|(?=\$))\$?\w{1,60}(?!\w)){0,30})"""
)
# awk: system("rm " $1), print "rm " $1 | "sh", "rm x" | getline. Scala: "rm x".!
COMMAND_IN_A_CHAIN = _pattern(
    rf"""\bsystem\(\s{{0,9}}{A_CHAIN}"""
    rf"""|{A_CHAIN}\s{{0,9}}(?:\|\s{{0,9}}(?:"(?:/bin/)?(?:ba)?sh"|getline\b)|\.\s{{0,9}}!(?!=))"""
)
# exec(open("x.py").read()), runpy.run_path("x.py")
RUNS_ANOTHER_FILE = _pattern(
    r"""\b(?:exec(?:file)?|run_path)\(\s*(?:compile\(\s*)?(?:(?:open|(?:pathlib\.)?Path)\(\s*)?"""
    r"""["']([^"'\n]{1,300})["']"""
)
# \! rm -rf x, and \i x.sql, which runs another file
COMMAND_IN_SQL = _pattern(
    r"""^[ \t]*(?:(?:\\!|\.(?:shell|system)\b)[ \t]*(\S.*)|(?:\\ir?|\\\.|\.read)[ \t]+["']?([^\s"';]+)"""
    r"""|source[ \t]+["']?([^\s"';]+\.sql)\b)""",
    "m",
)
# COPY orders TO PROGRAM 'gzip > orders.gz'
PROGRAM_IN_SQL = _pattern(r"\b(?:TO|FROM)\s+PROGRAM\s+'((?:[^'\n]|''){1,4000})'", "i")
# cmd = "rm -rf /data", which is run later, and cmd = "rm -rf " + folder
DELETES_IN_A_STRING = _pattern(
    r"""["'`]((?:sudo\s+)?rm\s+-(?=[a-zA-Z]*[rRf])[a-zA-Z]+\s+[^"'`\n]{0,300})"""
    r"""(?:["'`]\s{0,9}(?:[+&]|\.\.?|<>)\s{0,9}(?:[\w.]{1,60}\()?\$?(\w{1,60}))?"""
)
# cmd = ["rm", "-rf", folder], which is run later. Where no folder stands there, one is added later.
# But spawn("docker", ["rm", "-f", x]) is about a container.
DELETES_IN_A_LIST = _pattern(
    r"""((?<![\w-])(?:docker|podman|nerdctl|git)["'`]?\s{0,9}(?:[(,]|\)\s{0,99}\.args\(&?)\s{0,9})?"""
    r"""\[\s{0,99}((?:["']sudo["']\s{0,9},\s{0,99})?["']rm["']\s{0,9},\s{0,99}"""
    r"""["']-(?=[a-zA-Z]{0,9}[rRf])[a-zA-Z]{1,9}["'])(\s{0,9},\s{0,99}[^\s\]][^\]]{0,1000})?"""
)
IS_ESCAPED = _pattern(r"""\\(["'`])""")
IN_QUOTES = _pattern(r"""["'`]([^"'`]*)["'`]""")
IN_A_NAME = _pattern(r"\W")


def _plain(string: str) -> str:
    """'a', \"""a\""" and [[a]] without their quotes."""
    quotes = 3 if string.startswith(('"""', "'''")) else 2 if string.startswith("[[") else 1
    return IS_ESCAPED.sub(r"\1", string[quotes:-quotes])


def _up_to(depth: int) -> str:
    return r"(?:[^()\n]" + (rf"|\({_up_to(depth - 1)}\)" if depth else "") + "){0,200}"


# os.path.join(os.path.dirname(__file__), "x.sh"), str(Path(__file__).parent / "x.sh"), join(__dirname, 'x.sh'),
# HERE / "x.sh", and the same in {} in a text
A_PATH_IN_CODE = _pattern(
    r"(\$?\{)?(?<![\w$.])("
    r"(?:(?:(?:(?:os\.)?path\.)?(?:join|resolve|dirname|abspath|realpath|normpath)|(?:pathlib\.)?Path|fileURLToPath"
    rf"|os\.fspath|str)\({_up_to(3)}\)"
    r"""|[A-Za-z_]\w{0,60}(?=(?:\.parent){0,5}\s{1,9}/\s{1,9}(?:"[^"\n]{0,200}"|'[^'\n]{0,200}')))"""
    rf"(?:\.(?:parent\b|parents\[\d\]|pathname\b|(?:resolve|absolute|as_posix|joinpath|with_name)\({_up_to(1)}\))"
    r"""|\s{0,9}/\s{0,9}(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'|[\w.]{1,60}(?!\()))*)(\})?"""
)
IS_JOINED = _pattern(rf"^{JOINS_A_PATH}$")
IS_BESIDE = _pattern(r"\.with_name\(")
IS_NO_PLAIN_PATH = _pattern(r"""["'`\\\s]""")
A_NAME_IN_IT = _pattern(r"\$(\w+)")
FOLDER_IN_A_TEXT = _pattern(r"\$\{(?:__dirname|import\.meta\.dirname)\}|(?<!\$)\{os\.getcwd\(\)\}")
# Every text in Python, so that the end of one is not taken for the start of another: "-rf", "x". Of f"{folder}/x.sh",
# the letter comes first.
TEXTS_IN_PYTHON = _pattern(
    r"""(?:(?<!\w)([rRbBuUfF]{1,2}))?(\"""[\s\S]{0,4000}?\"""|'''[\s\S]{0,4000}?'''"""
    r"""|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)"""
)
HOLDS_A_NAME = _pattern(r"""^(["'])(?!\1)[^`\\\n]*(?<!\{)\{\w{1,60}\}(?!\})[^`\\\n]*\1$""")
NAME_IN_A_TEXT = _pattern(r"(?<![{$])\{(\w{1,60})\}(?!\})")
IS_ONE_BRACE = _pattern(r"\{\{|\}\}")


def _in_one_way(code: str, kind: str) -> str:
    """The same code, but the paths and texts that are put together in it are all written in one way:
    path.join("$PWD/x.sh") and `${folder}/x.sh`."""
    if kind not in ("python", "node"):
        return code

    def plain_path(found: re.Match[str]) -> str:
        opens, given, closes = found[1] or "", found[2], found[3] or ""
        is_in_text = bool(opens and closes)
        if not is_in_text and IS_JOINED.match(given):
            return found[0]
        path = _path_written(IS_BESIDE.sub(".parent / (", given))
        if path is None or IS_NO_PLAIN_PATH.search(path):
            return found[0]
        return A_NAME_IN_IT.sub(r"${\1}", path) if is_in_text else f'{opens}path.join("{path}"){closes}'

    def plain_text(found: re.Match[str]) -> str:
        letters, given = found[1] or "", found[2]
        if "f" not in letters.lower() or not HOLDS_A_NAME.match(given):
            return found[0]
        return "`" + IS_ONE_BRACE.sub(lambda mark: mark[0][0], NAME_IN_A_TEXT.sub(r"${\1}", given[1:-1])) + "`"

    text = A_PATH_IN_CODE.sub(plain_path, FOLDER_IN_A_TEXT.sub("${PWD}", _with_plain_paths(code)))
    return TEXTS_IN_PYTHON.sub(plain_text, text) if kind == "python" else text


def _path_of(joined: str) -> str:
    """path.join(__dirname, 'dist') is dist."""
    parts = IN_QUOTES.findall(joined)
    return PUT_IN if not parts or any(part.startswith("/") for part in parts) else "/".join(parts)


# "a", 'a', `a`, a path that is put together, or a name. The names in quote(a) and f"a" are left out.
AN_ITEM = _pattern(
    rf"""({PLUS}\s{{0,9}})?(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`]*)`|{JOINS_A_PATH}"""
    r"""|(?<![\w$])(?<![\w$]\.)([\w.$]{1,200})(?![\w.$"'`]|\((?!\))))"""
)
BEGINS_AN_ITEM = _pattern(r"""["'`\w.$+<&]""")
IS_NOT_CLOSED = _pattern(r""""(?:[^"\\\n]|\\.)*|'(?:[^'\\\n]|\\.)*|`[^`]*""")
STANDS_FOR = {"sys.executable": "python3", "process.execPath": "node"}
HOLDS_ONLY_NAMES = _pattern(r"""^[^"`\\$]*(?:\$\{\w+\}[^"`\\$]*)+$""")  # `${folder}/x.sh`
HOLDS_SEVERAL = _pattern(r"""^-\S{0,99}\s(?:[^'"]|"[^"]*"|'[^']*'){0,4000}$""")


def _items_in(text: str) -> Iterator[re.Match[str]]:
    """The same as `AN_ITEM.finditer(text)`. But where a quote is not closed, the others like it that stand before that
    place are not either. So nobody has to look from each of them to the end again."""
    at = 0
    not_closed_until: dict[str, int] = {}
    while begin := BEGINS_AN_ITEM.search(text, at):
        at = begin.start()
        if at < not_closed_until.get(begin[0], 0):
            at += 1
        elif item := AN_ITEM.match(text, at):
            yield item
            at = item.end()
        else:
            rest = IS_NOT_CLOSED.match(text, at)
            not_closed_until[begin[0]] = rest.end() if rest else 0
            at += 1


def _listed(items: str | None, has_names: bool = True) -> str:
    """The arguments of a function as words for the shell: "-rf", dir, dir + "/x". What only the script knows becomes a
    variable."""
    words = []
    for item in _items_in(items or ""):
        plus, one, other, another, path, name = item.groups()
        between = "" if plus else " "
        if name:
            words.append(between + (STANDS_FOR.get(name) or f'"${IN_A_NAME.sub("_", name)}"') if has_names else "")
        elif path is not None:
            words.append(f'{between}"{_path_of(path)}"')
        elif another is not None and HOLDS_ONLY_NAMES.match(another):
            words.append(f'{between}"{another}"')
        else:
            text = next(given for given in (one, other, another) if given is not None)
            several = IS_ESCAPED.sub(r"\1", text)  # Process.Start("bash", "-c \"rm -rf x\""), system2("rm", "-rf x")
            is_one = HOLDS_SEVERAL.match(several) is None
            words.append(between + ("'" + text.replace("'", "'\\''") + "'" if is_one else several))
    return "".join(words)


def _put_together(items: str | None) -> str:
    """What goes on with the text before it: 'rm -rf ' + dir + '/x' is rm -rf ${dir}/x."""
    parts = []
    for item in _items_in(items or ""):
        _, one, other, another, path, name = item.groups()
        if name:
            parts.append(f"${{{IN_A_NAME.sub('_', name)}}}")
        elif path is not None:
            parts.append(_path_of(path))
        else:
            parts.append(IS_ESCAPED.sub(r"\1", next(given for given in (one, other, another) if given is not None)))
    return "".join(parts)


BEGINS_ARGUMENTS = _pattern(r"\.args?\(")
IS_PUT_IN_BY_RUBY = _pattern(r"#\{[@$]?(\w{0,60})[^{}\n]{0,200}\}")


def _lines_in(code: str, kind: str) -> list[str]:
    """The commands that code runs, as lines of shell."""

    def first(groups: Iterable[str | None]) -> str | None:
        return next((one for one in groups if one is not None), None)

    code = _in_one_way(code, kind)
    lines = []
    for found in COMMAND_IN_A_STRING.finditer(code):
        # In exec("ls", "-l", folder), the folder is a word of the command. In exec("ls -l", options), the options are
        # none.
        text, goes_on, others, *lists = found.groups()
        words = f"{_listed(others, not HAS_BLANKS.search(text))} {_listed(first(lists))}"
        lines.append(f"{_plain(text)}{_put_together(goes_on)} {words}")
    for found in COMMAND_IN_A_LIST.finditer(code):
        items = _listed(first((found[2], *found.groups()[3:])))
        lines.append(f'{items} "{PUT_IN}"' if found[3] else items)
    if kind == "other":
        lines += [line for found in COMMAND_IN_BACKQUOTES.finditer(code) if (line := first(found.groups()))]
    if kind == "node":
        lines += COMMAND_IN_A_TEMPLATE.findall(code)
    if kind == "python":
        lines += [f"python3 '{path}'" for path in RUNS_ANOTHER_FILE.findall(code)]
    if kind == "sql":
        for command, *paths in (found.groups() for found in COMMAND_IN_SQL.finditer(code)):
            lines.append(f"psql -f '{first(paths)}'" if command is None else command)
        lines += [command.replace("''", "'") for command in PROGRAM_IN_SQL.findall(code)]
    if kind == "source":
        for pattern in PROGRAMS_AND_ARGUMENTS:
            for program, items in pattern.findall(code):
                lines.append(f"{program} {_listed(BEGINS_ARGUMENTS.sub(' ', items))}")
        lines += [_put_together(first(found.groups())) for found in COMMAND_IN_A_CHAIN.finditer(code)]
    if kind in ("other", "source"):
        # "rm -rf #{dir}" in Ruby and Elixir. For the shell, it would be a comment.
        return [IS_PUT_IN_BY_RUBY.sub(lambda found: f"${{{found[1] or '_'}}}", line) for line in lines]
    return lines


# Lines that are only a comment.
COMMENTS_IN_PYTHON = _pattern(r"^[ \t]*#.*$", "m")
COMMENTS = _pattern(r"^[ \t]*(?://|#(?!\S)).*$", "m")
COMMENTS_IN_SQL = _pattern(
    r"(^[ \t]*[\\.].*|'(?:[^'\n]|'')*')|--.*|/\*(?!!)[\s\S]*?(?:\*/|(?![\s\S]))",
    "m",
)
IS_WRITTEN_IN_R = _pattern(r"^[ \t]*[\w.]+[ \t]*<-\s", "m")
REMOVES_IN_R = _pattern(r"(?<![\w.])rm\(")
# path.unlink(missing_ok=True)
NAMES_NO_PATH = _pattern(r"^\s*(?:\w+\s?=\s?\w+\s*)?$")
BEGINS_WITH_A_FOLDER = _pattern(r"^\$(?:[\w.$]+|\{[^{}]*\})/")


def _without_comments(code: str, kind: str) -> str:
    r"""In SQL, a comment can stand anywhere, but not in a text, and `\! ls --all` holds none."""
    if kind == "sql":
        return COMMENTS_IN_SQL.sub(lambda found: f"{found[1] or ''} ", code)
    text = (COMMENTS_IN_PYTHON if kind == "python" else COMMENTS).sub("", code)
    return REMOVES_IN_R.sub("forget(", text) if kind == "other" and IS_WRITTEN_IN_R.search(text) else text


def _look_into_code(code: str, kind: str, script: _Content, depth: int = 0) -> list[_Script]:
    facts, values_of = script.facts, script.lines.variables
    if not _is_new(script, kind, code, depth) or not values_of:
        return []

    def is_fine(path: str | None) -> bool:
        if path is None:
            return False
        word = _Word(path, is_open=True, is_quoted=True)
        return all(
            # path.join(root, 'dist'): a folder of the project, wherever that is
            script.is_made_again(BEGINS_WITH_A_FOLDER.sub("", one.text, count=1))
            for way in _ways_to_fill([word], values_of)
            for one in _words_of(word, way, values_of)
        )

    text = _without_comments(code, kind)
    for found in DELETES.finditer(text):
        on, target, name = found.groups()
        on, given = on or "", target or "" if name is None else name
        if not is_fine(_path_written(on if NAMES_NO_PATH.match(given) else given)):
            if not script.is_own_folder(f"{on} {given}"):
                facts["deletes_data"] = True
    if RUNS_COMMANDS.search(text):
        plain_text = _in_one_way(text, kind)
        for line, name in DELETES_IN_A_STRING.findall(plain_text):
            _look_into_shell(f'{line}"${name}"' if name else line, script, depth + 1)
        for other, start, rest in DELETES_IN_A_LIST.findall(plain_text):
            if not other:
                _look_into_shell(_listed(start) + (_listed(rest) if rest else ' "$_"'), script, depth + 1)
    if _deletes_in_sql(text, kind):
        facts["deletes_data"] = True
    if TALKS.search(text):
        facts["uses_network"] = True
    without_keys = SIGNS_IN_WITH.sub("", text)
    if READS_ALL_VARIABLES.search(text) or READS_KEY_FILES.search(without_keys) or _goes_through_keys(without_keys):
        facts["reads_secrets"] = True
    ways = [HIDES]
    if kind == "python":
        ways.append(HIDES_IN_PYTHON)
    if kind not in ("source", "sql"):
        ways.append(EVALUATES)
    if kind == "other":
        ways.append(EVALUATES_A_VALUE)
    runs_what_it_makes = any(way.search(text) for way in ways)
    # Every framework imports by a name that it works out, so in a file that a script imports this alone says nothing.
    if runs_what_it_makes and not script.lines.is_loaded:
        facts["hides_code"] = True
    if DECODES.search(text) and (runs_what_it_makes or RUNS_COMMANDS.search(text)):
        facts["hides_code"] = True
    if depth >= MAX_NESTED:
        return []
    more: list[_Script] = []
    for line in _once(_lines_in(text, kind)):
        more += [*_look_into_shell(line, script, depth + 1), *_started_inside(line, script)]
    return more
