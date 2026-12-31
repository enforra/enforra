"""What Enforra learns about the scripts that a tool call starts, and that nobody can swap a script once it was checked."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from pathlib import Path

import pytest

from enforra_guard import Blocked, Guard
from fake_enforra import ALLOW, approval

NAMES = ("deletes_data", "reads_secrets", "uses_network", "hides_code", "not_read")
CLEANUP = 'import shutil\nshutil.rmtree("/data")\n'
VECTORS = Path(__file__).parents[2] / "test-vectors" / "scripts.json"  # a package from PyPI comes without them


def facts(*found: str) -> dict:
    return {name: name in found for name in NAMES}


def project(folder: Path, files: dict[str, str]) -> Path:
    for name, text in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(text)
    return folder


def said(enforra) -> dict | None:
    """What the last request says about scripts, without the fingerprint."""
    script = enforra.bodies("decide")[-1]["context"].get("script")
    if script is None:
        return None
    fingerprint = script.pop("fingerprint")
    assert len(fingerprint) == 16 and int(fingerprint, 16) >= 0
    return script


@pytest.mark.skipif(not VECTORS.exists(), reason="The test vectors are in the repository, not in this package.")
def test_the_same_fingerprint_as_from_our_other_packages_in_every_folder(enforra, tmp_path):
    shared = json.loads(VECTORS.read_text(encoding="utf-8"))["fingerprints"]
    for call in shared["calls"]:
        project(tmp_path, call["files"])
        guard = Guard("support-agent", api_key=shared["api_key"], command_folder=tmp_path)
        guard.run("shell", {"command": call["command"]}, lambda args: "it ran")
        script = enforra.bodies("decide")[-1]["context"]["script"]
        assert script["fingerprint"] == call["fingerprint"], call["command"]


@pytest.fixture(params=["sync", "async"])
def run(request):
    def sync_way(tool, args, context=None, **settings):
        return Guard("support-agent", **settings).run(tool, args, lambda args: "it ran", context=context)

    def async_way(tool, args, context=None, **settings):
        return asyncio.run(Guard("support-agent", **settings).arun(tool, args, lambda args: "it ran", context=context))

    return sync_way if request.param == "sync" else async_way


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("shell", {"command": "python3 cleanup.py"}),
        ("anything", {"cmd": "python3 cleanup.py"}),
        ("anything", {"shell_command": "python3 cleanup.py", "timeout": 5}),
        ("anything", {"bashCommand": "python3 cleanup.py"}),
        ("terminal", {"commands": ["ls", "python3 cleanup.py"]}),
        ("terminal", {"commands": [["ls"], ["python3", "cleanup.py"]]}),
        ("exec", {"command": ["python3", "cleanup.py"]}),
        ("exec", {"command": ("python3", "cleanup.py")}),
        ("exec", {"command": ["bash", "-lc", "python3 cleanup.py"]}),
        ("exec", {"command": ["python3 cleanup.py"]}),
        ("exec", {"command": "python3", "args": ["cleanup.py"]}),
        ("anything", {"steps": [{"command": "ls"}, {"command": "python3 cleanup.py"}]}),
        ("anything", {"action": {"type": "exec", "command": ["python3", "cleanup.py"]}}),
        ("shell", {"command": 'python3 "only here.py"', "cwd": "app"}),
        ("shell", {"command": ["python3", "only here.py"], "working_directory": "./app/"}),
        ("run_bash", {"input": "python3 cleanup.py"}),
        ("BashTool", {"script": "python3 cleanup.py"}),
        ("shell", {"__arg1": "python3 cleanup.py"}),  # LangChain, for a tool with only one argument
        ("powershell", {"script": "python3 cleanup.py"}),
        ("powershell", {"command": ["python3", "cleanup.py"]}),
        ("powershell", {"commands": [["python3", "cleanup.py"], ["ls"]]}),
        ("PowerShell", {"command": r"$x = python3 .\cleanup.py"}),
        ("pwsh", {"command": r"& .\cleanup.py"}),
    ],
)
def test_the_ways_in_which_tools_get_their_commands(enforra, run, tmp_path, tool, args):
    project(tmp_path, {"cleanup.py": CLEANUP, "app/only here.py": CLEANUP})
    assert run(tool, args, command_folder=tmp_path) == "it ran"
    assert said(enforra) == facts("deletes_data")


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("shell", {"command": "npm test"}),
        ("search", {"input": "what does python3 cleanup.py do? it's odd"}),
        ("read_file", {"path": "cleanup.py"}),
        ("send_email", {"body": "python3 cleanup.py"}),
        ("shell", {"command": 7, "args": ["cleanup.py"]}),
        ("shell", {"command": []}),
    ],
)
def test_what_is_not_looked_into(enforra, run, tmp_path, tool, args):
    project(tmp_path, {"cleanup.py": CLEANUP})
    run(tool, args, command_folder=tmp_path)
    assert said(enforra) is None


def test_nothing_is_read_until_somebody_says_where_the_commands_run(enforra, run, tmp_path, monkeypatch):
    monkeypatch.chdir(project(tmp_path, {"cleanup.py": CLEANUP}))
    run("shell", {"command": "python3 cleanup.py"})
    assert said(enforra) is None
    run("shell", {"command": "python3 cleanup.py"}, command_folder=".")
    assert said(enforra) == facts("deletes_data")


@pytest.mark.parametrize("folder", [None, "//server.example/share", "\\\\server.example\\share"])
def test_a_script_that_is_not_there_and_a_folder_on_the_network(enforra, run, tmp_path, folder):
    run("shell", {"command": "python3 x.py", "cwd": folder}, command_folder=tmp_path)
    assert said(enforra) == facts("not_read")


def test_no_line_of_a_script_is_sent(enforra, run, tmp_path, caplog):
    project(tmp_path, {"x.py": f'MARKER = "not for anybody"\n{CLEANUP}'})
    run("shell", {"command": "python3 x.py"}, command_folder=tmp_path)
    run("shell", {"command": "python3 x.py"}, command_folder=tmp_path, hide=["command"])
    assert said(enforra) == facts("deletes_data")
    everything = json.dumps([body for step in ("decide", "register") for body in enforra.bodies(step)]) + caplog.text
    assert "MARKER" not in everything and "rmtree" not in everything


def test_what_the_developer_says_about_scripts_stays(enforra, run, tmp_path):
    project(tmp_path, {"x.py": "print(1)\n"})
    own = {"script": {"owner": "jane", "uses_network": True}}
    run("shell", {"command": "python3 x.py"}, own, command_folder=tmp_path)
    assert said(enforra) == {"owner": "jane", **facts("uses_network")}
    run("shell", {"command": "python3 x.py"}, {"script": "nightly"}, command_folder=tmp_path)
    assert said(enforra) == facts()


CHANGED = r"the script changed after it was checked, so the call did not run\. Run it again to check the new one\."


def test_after_a_yes_only_the_same_script_runs(enforra, run, tmp_path, monkeypatch):
    monkeypatch.setattr(Guard, "poll_seconds", 0.1)
    enforra.rules["shell"] = approval("pending", "pending", "approved")
    project(tmp_path, {"x.sh": "python3 y.py\n", "y.py": "print(1)\n"})
    assert run("shell", {"command": "bash x.sh"}, command_folder=tmp_path) == "it ran"
    assert [body["status"] for body in enforra.bodies("result")] == ["executed"]

    def swap() -> None:
        while enforra.steps().count("decide") < 2 or enforra.steps()[-1] != "status":
            time.sleep(0.005)
        (tmp_path / "y.py").write_text("print(2)\n")

    enforra.rules["shell"] = approval("pending", "pending", "approved")
    thread = threading.Thread(target=swap, daemon=True)
    thread.start()
    with pytest.raises(Blocked, match=CHANGED):
        run("shell", {"command": "bash x.sh"}, command_folder=tmp_path)
    thread.join()
    result = enforra.bodies("result")[-1]
    assert (result["status"], result["error_message"]) == ("failed", "ScriptChanged")


@pytest.mark.parametrize("way", ["sync", "async"])
def test_a_permit_that_somebody_keeps_is_for_the_same_script_only(enforra, tmp_path, way):
    project(tmp_path, {"x.py": "print(1)\n"})
    guard = Guard("support-agent", command_folder=tmp_path)
    ran = []

    def use(permit):
        if way == "sync":
            return guard.use(permit, ran.append)
        return asyncio.run(guard.ause(permit, ran.append))

    def ask():
        args = {"command": "python3 x.py"}
        return guard.ask("shell", args) if way == "sync" else asyncio.run(guard.aask("shell", args))

    use(ask())
    assert len(ran) == 1
    kept = ask()
    (tmp_path / "x.py").write_text("print(2)\n")
    with pytest.raises(Blocked, match=CHANGED):
        use(kept)
    enforra.rules["shell"] = {**ALLOW, "enforcement_mode": "observe"}
    kept = ask()
    (tmp_path / "x.py").write_text("print(3)\n")
    use(kept)
    assert len(ran) == 2


def test_another_script_does_not_run_either_when_no_person_was_asked(enforra, run, tmp_path):
    """Except in a project that only watches."""

    def swapping(body: dict) -> dict:
        (tmp_path / "x.py").write_text(f"print({len(enforra.requests)})\n")
        return body["args_summary"]

    project(tmp_path, {"x.py": "print(0)\n"})
    enforra.rules["shell"] = {**ALLOW, "effective_args": swapping}
    with pytest.raises(Blocked, match=CHANGED):
        run("shell", {"command": "python3 x.py"}, command_folder=tmp_path)
    assert enforra.steps() == ["decide"]
    enforra.rules["shell"] = {**ALLOW, "effective_args": swapping, "enforcement_mode": "observe"}
    assert run("shell", {"command": "python3 x.py"}, command_folder=tmp_path) == "it ran"
    enforra.rules["shell"] = ALLOW
    assert run("shell", {"command": "python3 x.py"}, command_folder=tmp_path) == "it ran"
