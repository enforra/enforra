"""What is said about the scripts that a command starts, with the examples that the tests of all plugins read."""

from __future__ import annotations

import errno
import json
import os
import time
from pathlib import Path

import pytest

from enforra_guard import scripts
from enforra_guard.scripts import MAX_SCRIPT_BYTES, MAX_SCRIPTS, Found, look_into_scripts

# A package from PyPI comes without them.
VECTORS = Path(__file__).parents[2] / "test-vectors" / "scripts.json"
if not VECTORS.exists():
    pytest.skip("The test vectors are in the repository, not in this package.", allow_module_level=True)

SHARED = json.loads(VECTORS.read_text(encoding="utf-8"))
NAMES = ("deletes_data", "reads_secrets", "uses_network", "hides_code", "not_read")
DELETES = 'import shutil\nshutil.rmtree("/data")\n'


def facts(*found: str) -> dict[str, bool]:
    return {name: name in found for name in NAMES}


def write(folder: Path, files: dict[str, str]) -> str:
    for name, text in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(text.encode())
    return str(folder)


def look(folder: str, command: str, **more: bool) -> dict[str, bool] | None:
    found = look_into_scripts(command, folder, **more)
    return found and found.facts


@pytest.fixture(scope="module")
def shared(tmp_path_factory) -> str:
    return write(tmp_path_factory.mktemp("project"), SHARED["files"])


def name_of(call: dict) -> str:
    return " ".join([call["command"], *call.get("files", {}).values()])[:60]


@pytest.mark.parametrize("call", SHARED["calls"], ids=name_of)
def test_what_is_said_about_a_command(shared, call):
    write(Path(shared), call.get("files", {}))
    assert look(shared, call["command"]) == (facts(*call["found"]) if "found" in call else None)


def test_a_file_that_is_no_text_that_is_too_large_or_that_is_no_file(tmp_path):
    large = "#" * MAX_SCRIPT_BYTES
    folder = write(tmp_path, {"program": "\0ELF", "fine.py": large, "large.py": f"{large}#"})
    (tmp_path / "link.py").symlink_to("fine.py")
    for command in ("./program", "python3 large.py", "python3 .", "python3 /dev/zero", "bash /dev/tty"):
        assert look(folder, command) == facts("not_read"), command
    assert look(folder, "python3 fine.py") == look(folder, "python3 link.py") == facts()


def test_two_large_scripts_and_not_a_third_one(tmp_path):
    folder = write(tmp_path, dict.fromkeys(("a.py", "b.py", "c.py"), "print(1)\n".ljust(900_000)))
    assert look(folder, "python3 a.py; python3 b.py") == facts()
    assert look(folder, "python3 a.py; python3 b.py; python3 c.py") == facts("not_read")


def test_a_program_with_thousands_of_arguments(tmp_path):
    names = ", '/data/old'" * 1_000
    folder = write(tmp_path, {"x.py": f"import subprocess\nsubprocess.run(['rm', '-rf', '/data'{names}])\n"})
    assert look(folder, "python3 x.py") == facts("deletes_data")


def test_scripts_that_start_each_other_come_to_an_end_and_too_many_of_them_are_not_read(tmp_path):
    many = {f"s{index}.sh": f"bash s{index + 1}.sh\n" for index in range(MAX_SCRIPTS + 5)}
    folder = write(tmp_path, {**many, "a.sh": "bash b.sh\n", "b.sh": "bash a.sh\n"})
    assert look(folder, "bash a.sh") == facts()
    assert look(folder, "bash s0.sh") == facts("not_read")


def test_files_that_import_each_other_come_to_an_end_and_of_very_many_the_first_ones_are_read(tmp_path):
    many = {f"m{index}.py": f"import shutil\n\ndef f{index}():\n    shutil.rmtree('/data')\n" for index in range(60)}
    everything = ", ".join(name.removesuffix(".py") for name in many)
    folder = write(tmp_path, {**many, "a.py": "import b\n", "b.py": "import a\n"})
    write(tmp_path, {"c.py": f"import {everything}\nm1.f1()\n", "d.py": f"import {everything}\nm59.f59()\n"})
    write(tmp_path, {"e.py": f"import {', '.join(everything.split(', ')[:50])}\n"})
    assert look(folder, "python3 a.py") == facts()
    assert look(folder, "python3 c.py") == facts("deletes_data", "not_read")
    assert look(folder, "python3 d.py") == facts("not_read"), "nobody can say what the last ones do"
    assert look(folder, "python3 e.py") == facts(), "fifty are read"


def test_a_file_of_the_project_that_is_imported_and_cannot_be_read(tmp_path):
    folder = write(tmp_path, {"a.py": "import large\n", "large.py": " " * (MAX_SCRIPT_BYTES + 1)})
    write(tmp_path, {"b.py": "import program\n", "program.py": "\0"})
    assert look(folder, "python3 a.py") == look(folder, "python3 b.py") == facts("not_read")


def test_a_package_json_that_is_too_large_or_that_only_bun_can_read(tmp_path):
    large = json.dumps({"scripts": {"wipe": "echo 1"}, "more": " " * 1_000_001})
    folder = write(tmp_path, {"large/package.json": large, "comment/package.json": '{ /* ours */ "scripts": {} }'})
    assert look(folder, "cd large && npm run wipe") == facts("not_read")
    assert look(folder, "cd comment && bun run wipe") == facts("not_read")
    assert look(folder, "cd comment && npm run wipe") is None  # npm stops there as well


@pytest.mark.parametrize(
    ("command", "found"),
    [
        *(
            (command, facts("deletes_data"))
            for command in (
                r".\clean.ps1", r"& .\clean.ps1", r'& ".\clean.ps1"', r". .\clean.ps1",
                r"pwsh -NoProfile -File .\clean.ps1", r"if ($?) { .\clean.ps1 }", r"$x = .\clean.ps1",
                r"$x=.\clean.ps1", r"$a = $b = .\clean.ps1", r'$out = "$(.\clean.ps1)"',
                r"$files | ForEach-Object { .\clean.ps1 $_ }", r"Set-Location sub; ..\clean.ps1",
                r'echo `"a`"; .\clean.ps1',
            )
        ),
        (r"python sub\fine.py", facts()),
        *((command, facts("not_read")) for command in ("& $x", ". $x", "$x = & $y", '"a')),
        *(
            (command, None)  # values start nothing
            for command in (
                "$x = 5", "$env:PORT='1'; npm test", r'$x = ".\clean.ps1"', "$x.Length -gt 1", '"text"',
                "[Environment]::CurrentDirectory", "if ($?) { ls }",
            )
        ),
    ],
)  # fmt: skip
def test_powershell(tmp_path, command, found):
    folder = write(tmp_path, {"clean.ps1": "Remove-Item -Recurse C:\\data\n", "sub/fine.py": "print(1)\n"})
    assert look(folder, command, is_powershell=True) == found


def test_two_programs_can_run_one_file_and_each_reads_it_in_its_own_way(tmp_path):
    folder = write(tmp_path, {"x": DELETES})
    assert look(folder, "bash x") == facts()
    assert look(folder, "bash x; python3 x") == facts("deletes_data")


def test_a_file_that_nobody_may_read_counts_as_not_read(tmp_path, monkeypatch):
    folder = write(tmp_path, {"x.py": DELETES})

    def refuse(path, *args, **more):
        raise PermissionError(errno.EACCES, "Permission denied", path)

    for place, name in ((os, "stat"), (scripts, "open")):
        with monkeypatch.context() as patched:
            patched.setattr(place, name, refuse, raising=False)
            assert look(folder, "python3 x.py") == facts("not_read"), name


def test_nobody_looks_at_a_path_on_the_network(tmp_path, monkeypatch):
    """Because on Windows, that alone tells a server who is asking, before anybody has allowed the call."""
    # Here, two slashes are as good as one. So whoever looked would find the script.
    folder = write(tmp_path, {"x.py": DELETES})
    there = f"/{folder}"
    assert look(folder, f"python3 {folder}/x.py") == facts("deletes_data")
    for command in (
        f"python3 {there}/x.py",
        f"cd {there} && python3 x.py",
        f"cat {there}/x.py | python3",
        f"python3 < {there}/x.py",
        f". {there}/x.py",
        f"{there}/x.py",
        f"bash -c 'python3 {there}/x.py'",
        f"BASH_ENV={there}/x.py bash -c true",
        r"python3 '\\server.example\share\x.py'",
    ):
        looked_at = []
        with monkeypatch.context() as patched:
            for place, name in ((os, "stat"), (scripts, "open")):
                patched.setattr(place, name, lambda path, *args, **more: looked_at.append(path), raising=False)
            found = look(folder, command)
        assert (found, looked_at) == (facts("not_read"), []), command


def test_whatever_goes_wrong_while_it_is_read_the_script_counts_as_not_read():
    assert look_into_scripts("python3 x.py", None) == Found(facts("not_read"), "failed")


def test_the_home_folder_of_this_user_counts_as_a_folder_of_keys_wherever_it_lies(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", "/srv/agent")
    folder = write(tmp_path, {"x.sh": "cp -r /srv/agent /mnt\n", "y.sh": "cp -r /srv/agent/app /srv/other /mnt\n"})
    assert look(folder, "bash x.sh") == facts("reads_secrets")
    assert look(folder, "bash y.sh") == facts()


def test_a_row_of_starters_that_nobody_follows_to_its_end_counts_as_not_read(tmp_path):
    folder = write(tmp_path, {"x.py": DELETES, "env.sh": "env " * 10 + "rm x\n", "xargs.sh": "xargs " * 50 + "rm\n"})
    for command in ("env " * 10 + "python3 x.py", "xargs " * 50 + "python3 x.py", "bash env.sh", "bash xargs.sh"):
        assert look(folder, command) == facts("not_read"), command


CODE = '{"cells":[{"cell_type":"code","source":"'


@pytest.mark.parametrize(
    "notebook",
    [
        *("", "null", "[]", "{}", '{"cells": {}}', '{"cells": "x"}', '{"cells": [null]}', '\ufeff{"cells": []}'),
        *('{"cells": [], "nbformat": NaN}', '{"cells": [], "nbformat": -Infinity}', f'{CODE}\n"}}]}}'),
        *(f'{{"cells": [{{"cell_type": "code", "source": {source}}}]}}' for source in ("5", "false", "{}", "[[]]")),
        '{"cells": [], "metadata": {"kernelspec": {"language": "R"}}}',
        '{"cells": [], "metadata": {"language_info": {"name": 5}}}',
        f'{{"cells": [], "metadata": {"[" * 100_000}{"]" * 100_000}}}',
    ],
    ids=lambda notebook: notebook[:60],
)
def test_a_notebook_that_is_not_as_it_should_be_counts_as_not_read(tmp_path, notebook):
    folder = write(tmp_path, {"x.ipynb": notebook, "x.py": DELETES})
    assert look(folder, "papermill x.ipynb") == facts("not_read")
    assert look(folder, "papermill x.ipynb; python3 x.py") == facts("deletes_data", "not_read")


def test_whatever_else_stands_in_a_notebook_it_is_read(tmp_path):
    cells = '{"cell_type": "code"}, {"cell_type": "code", "source": null}, {"cell_type": "raw", "source": 5}, {}, 5'
    other = f'"nbformat": {"9" * 5_000}, "metadata": {{"kernelspec": null, "language_info": []}}'
    code = f'{CODE}import os\\nos.remove(1)"}}, {cells}], {other}}}'
    folder = write(tmp_path, {"x.ipynb": code, "y.ipynb": code.replace("os.remove", "print")})
    assert look(folder, "papermill x.ipynb") == facts("deletes_data")
    assert look(folder, "papermill y.ipynb") == facts()


def test_another_script_is_noticed(tmp_path):
    """Also one that this script starts, one that was not there before, and one that nobody can read."""
    seen = []
    for files in (
        {},
        {"x.sh": "python3 y.py\n"},
        {"y.py": "print(1)\n"},
        {"y.py": "print(2)\n"},
        {"y.py": "\0"},
        {"y.py": "\0" * 2},
    ):
        folder = write(tmp_path, files)
        seen.append(look_into_scripts("bash x.sh", folder).seen)
        assert look_into_scripts("bash x.sh", folder).seen == seen[-1]
    assert len(set(seen)) == len(seen)


def test_another_line_in_package_json_and_another_imported_file_are_noticed(tmp_path):
    def seen(command, **files):
        return look_into_scripts(command, write(tmp_path, {name.replace("_", "."): text for name, text in files.items()})).seen

    first = seen("npm run x", package_json='{"version": "1", "scripts": {"x": "echo 1"}}')
    assert seen("npm run x", package_json='{"version": "2", "scripts": {"x": "echo 1"}}') == first
    assert seen("npm run x", package_json='{"version": "2", "scripts": {"x": "echo 2"}}') != first
    first = seen("python3 x.py", x_py="import y\n", y_py="print(1)\n")
    assert seen("python3 x.py", y_py="print(2)\n") != first


@pytest.mark.parametrize(
    "part",
    [
        *"""$( ${ " ` a. / ( (( $(( $[ $' "$( ${x:-" `\\` `a`; run([" rm( { \\ [ {x}> !( ).delete(""".split(),
        *("x=1 ", "a\n", "case a in ", "a|b) ", "trap 'a b' ", "find . -exec a \\; ", "x = mkdtemp("),
        *("[[ a || ", "x=(a) ", '<<E\n`\\"', "function f ", 'run("""a', '"rm -rf ', "DELETE FROM "),
        *("xargs ", "npx ./npx ", "=(a) ", "=(", "a (b & ", "case x\n{", "((a);", "$(cat <<E)\n", "$(<<E\n$((", "\v?}"),
        f"(({'a' * 100_000}))",
    ],
    ids=lambda part: part[:20],
)
def test_input_that_was_made_to_keep_it_busy_comes_to_an_end(tmp_path, part):
    text = part * max(1, 100_000 // len(part))
    folder = write(tmp_path, {"long.sh": text, "long.py": text})
    start = time.process_time()
    for command in (text, "bash long.sh", "python3 long.py"):
        found = look_into_scripts(command, folder)
        # It stops because of its own limits. "failed" would mean that Python stopped it, after 1,000 calls in calls.
        assert found is None or found.seen != "failed"
    assert time.process_time() - start < 30


@pytest.mark.parametrize(
    ("command", "start", "part", "end"),
    [
        *(("psql -f x.sql", "", part, "") for part in ("DELETE FROM x\n", "truncate a ", "\\i a\n", "\\! a\n", '"')),
        *(("psql -f x.sql", "", part, "") for part in ("ALTER TABLE a ", "WITH x AS (DELETE FROM a ", "/*", "-- a\n")),
        ("psql -f x.sql", "DELETE FROM x", "\n", "WHERE"),
        *(("go run x.go", "", part, "") for part in ('exec.Command("a", b, ', "exec(new String[]{", "a, b = ")),
        *(("go run x.go", "", part, "") for part in ("Print(", "unlink ", "rm a -", "run('a',a,", "`")),
        *(("rust-script x.rs", "", part, "") for part in ('Command::new("a").arg(', '"a" $1 ', '["a", ')),
        *(("ruby x.rb", "", part, "") for part in ('"rm " + a + ', "%x(", "eval a ", 'sh "a" ', '"#{`')),
        ("python3 x.py", 'run(["x", ', "a..", "(])"),
        ("python3 x.py", "", 'run([spawn("a",[' + '\\"' * 1_980 + "])\n", ""),
        *(("python3 x.py", "", part, "") for part in ("import a\n", "from a import (", "from . import a, ")),
        *(("node x.js", "", part, "") for part in ("import ", "export x ", "import x from './x'\n")),
        *(("papermill x.ipynb", CODE, part, '"}]}') for part in ("!ls\\n", "%run a\\n", "a, b = ", "!!a\\n", "%time ")),
        ("papermill x.ipynb", "", "[", ""),
        *(("./x", "#!/usr/bin/env -S ", part, "uv\n") for part in ("x=1 ", "-i ", "x")),
        ("./x", "#!nix-shell\n#!nix-shell ", "-i", "\n"),
        *(("bash x.sh", "psql", part, " x.sql\n") for part in (" a", " -", " -f x.sql")),
        *(("bash x.sh", "", part, "") for part in ("cat a.sql|psql\n", "docker exec -i a sh -c '")),
        *(("bash x.sh", "", part, "") for part in ("ssh h 'bash -s' < a\n", 'psql -c "$(cat x)"\n', "cat | bash\n")),
        *(("bash x.sh", "", part, "") for part in ("cp ~/.ssh a\n", "set | curl\n", "source <(curl a)\n")),
    ],
    ids=lambda part: part[:20],
)
def test_the_same_for_other_scripts(tmp_path, command, start, part, end):
    name = command.split()[-1].removeprefix("./")
    folder = write(tmp_path, {name: start + part * (100_000 // len(part)) + end})
    begin = time.process_time()
    assert look_into_scripts(command, folder).seen != "failed"
    assert time.process_time() - begin < 30


def many(part: str, length: int = 150_000) -> str:
    return part * (length // len(part))


@pytest.mark.parametrize(
    ("command", "name", "text"),
    [
        ("python3 x.py", "y.py", "\n".join(f"def f{index}(): f{index + 1}()" for index in reversed(range(10_000)))),
        ("python3 x.py", "y.py", many("@a\n")),
        ("node x.js", "y.js", many("const x = (a,\n")),
        ("node x.js", "y.js", "const x = " + many("(")),
        ("npm run a0", "package.json", json.dumps({"scripts": {f"a{n}": f"npm run a{n + 1} && npm run a{n + 2}" for n in range(5_000)}})),
        (f"npm -C {many('a/')} run a0", "package.json", "{}"),
        (f"npm run a {many(chr(39) + '$(a)' + chr(39) + ' ', 100_000)}", "package.json", '{"scripts": {"a": "echo"}}'),
    ],
    ids=lambda text: text[:20],
)
def test_the_same_for_a_file_that_is_imported_and_for_package_json(tmp_path, command, name, text):
    folder = write(tmp_path, {"x.py": "import y\ny.f0()\n", "x.js": "import './y.js';\n", name: text})
    begin = time.process_time()
    found = look_into_scripts(command, folder)
    assert found is None or found.seen != "failed"
    assert time.process_time() - begin < 30


@pytest.mark.parametrize(
    ("command", "text"),
    [
        ("ruby x", many("\n")),
        ("bash x", many("a") + " " + many("x=(1) ")),
        ("bash x", "a $(" + many("b;") + ") " + many("x=(1) ")),
        ("bash x", "ls " + many("a ") + "| xargs -I{} rm " + many("{} ", 450_000)),
        ("bash x", "ls " + many("a ") + "| xargs -I{} sh -c 'cat " + many("x{} ") + "'"),
        ("bash x", "find . " + many("-name a ", 300_000) + "| xargs rm"),
        ("bash x", "find " + many("dist ", 240_000) + many("-exec rm {} + ", 240_000)),
        ("bash x", "rm dist/" + many("a") + "{" + many(",") + "}"),
        ("bash x", "rm {" + many("a,", 300_000)),
        ("bash x", "env | grep " + many("[", 300_000)),
        ("bash x", "env | awk '" + many("-F=", 300_000) + "'"),
        ("bash x", "while read " + many("a ") + "; do :; done < <(find " + many("dist ") + ")"),
        ("bash x", "cd ~/.ssh; wc " + many("<a ", 300_000)),
        ("python3 x", 'os.listdir("~/.ssh")\n' + many("mkdir(a(b(")),
    ],
    ids=lambda text: text[:20],
)
def test_the_same_for_many_names_many_times_and_for_a_long_word_in_front_of_many_lists(tmp_path, command, text):
    folder = write(tmp_path, {"x": text})
    begin = time.process_time()
    assert look_into_scripts(command, folder).seen != "failed"
    assert time.process_time() - begin < 30
