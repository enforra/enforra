"""What the scripts do that a tool call starts.

`python3 cleanup.py` shows a name, and not what happens. So the script is read here, on this computer, and Enforra gets a
yes or a no to a few questions. No line of it is sent. This file finds the commands in the arguments of a tool, and
scripts.py looks into the scripts that they start.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import shlex
from collections.abc import Iterator
from typing import Any

from .texts import last_word, meaning, same_name

_COMMAND = frozenset({"command", "cmd"})
_COMMANDS = frozenset({"commands", "cmds"})
_IS_A_SHELL = re.compile(r"(?:^|_)(?:(?:ba|z)?sh|(?:power_?)?shell|pwsh|terminal|console|cmd|commands?)(?:_|$)")
_IS_POWERSHELL = re.compile(r"(?:^|_)(?:power_?shell|pwsh)(?:_|$)")
# What a tool like "bash" may call its command. In other tools, these are something else.
_COMMAND_OF_A_SHELL = frozenset({"arg1", "code", "input", "line", "script", "text"})
# {"command": "python3", "args": ["x.py"], "cwd": "app"}
_ARGUMENTS = frozenset({"args", "argv", "arguments"})
_FOLDER = frozenset({"cwd", "workdir", "work_dir", "working_dir", "working_directory"})


def facts_about_scripts(tool: str, args: Any, folder: str, api_key: str) -> dict[str, Any] | None:
    """None when the call starts no script. `folder` is where the tools run their commands. `args` have to be plain JSON.

    The fingerprint is another one as soon as a script is, and the same in all our plugins. Without the API key, nobody
    can guess a script from it.
    """
    from .scripts import look_into_scripts  # takes a moment to load, and most agents start no script

    name = same_name(tool)
    is_powershell = _IS_POWERSHELL.search(name) is not None
    commands = _commands(args, _IS_A_SHELL.search(name) is not None, is_powershell)
    found = [one for command in commands if (one := look_into_scripts(command, folder, is_powershell))]
    if not found:
        return None
    facts: dict[str, Any] = {name: any(one.facts[name] for one in found) for name in found[0].facts}
    seen = "\n".join(one.seen for one in found).encode(errors="replace")  # a file can have a name that is no text
    return {**facts, "fingerprint": hmac.new(api_key.encode(), seen, hashlib.sha256).hexdigest()[:16]}


def _commands(value: Any, is_shell: bool, is_powershell: bool) -> Iterator[str]:
    """As lines of shell. The arguments can lie in each other: {"actions": [{"command": "..."}]}."""
    if isinstance(value, list):
        for item in value:
            yield from _commands(item, is_shell, is_powershell)
    if not isinstance(value, dict):
        return
    entries = [(same_name(name), item) for name, item in value.items()]
    more = next((item for name, item in entries if name in _ARGUMENTS), None)
    folder = next((item for name, item in entries if name in _FOLDER), None)
    for name, item in entries:
        command = _command(name, item, is_shell, is_powershell)
        if command is None:
            yield from _commands(item, is_shell, is_powershell)
            continue
        if _are_texts(more):
            command = f"{command} {shlex.join(more)}"
        yield f"cd {shlex.quote(folder)} && {command}" if isinstance(folder, str) and folder else command


def _command(name: str, value: Any, is_shell: bool, is_powershell: bool) -> str | None:
    last = last_word(meaning(name))
    if last not in _COMMANDS and last not in _COMMAND and not (is_shell and name in _COMMAND_OF_A_SHELL):
        return None
    if isinstance(value, str):
        return value
    if last in _COMMANDS and isinstance(value, list):  # ["cd app", "python3 x.py"] or [["python3", "x.py"], ["ls"]]
        lines = [_started(item, is_powershell) if _are_texts(item) else item for item in value]
        return "\n".join(lines) if _are_texts(lines) else None
    if _are_texts(value):  # ["python3", "x.py"]
        return value[0] if len(value) == 1 else _started(value, is_powershell)
    return None


def _started(words: list[str], is_powershell: bool) -> str:
    """A list of words starts the first one. In PowerShell, a line that begins with a text in quotes would only say it."""
    line = shlex.join(words)
    return f"& {line}" if is_powershell and line.startswith("'") else line


def _are_texts(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)
