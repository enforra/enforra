"""Linux agent process isolation for a simulation-only request interface.

Run on one explicitly supported Linux layout. Never fall back to an unisolated agent.
The trusted parent receives exactly one bounded JSON message, not executable code.
"""

import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import subprocess
from time import monotonic

MAX_MESSAGE = 4096
MAX_SECONDS = 5.0


def _unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError("invalid JSON constant")


def decode_message(content: bytes) -> object:
    return json.loads(content, object_pairs_hook=_unique_keys, parse_constant=_reject_constant)


def run_agent(script: Path, payload: object) -> object:
    encoded = json.dumps(payload, allow_nan=False).encode()
    if len(encoded) > MAX_MESSAGE:
        raise ValueError("agent input too large")
    unshare, bwrap = shutil.which("unshare"), shutil.which("bwrap")
    if not unshare or not bwrap:
        raise RuntimeError("Linux unshare and bubblewrap required; no unisolated fallback")
    script = script.resolve(strict=True)
    # No host workspace, home, credential store, environment, ROS socket or network
    # namespace in the sandbox. The only app input/output is bounded stdio.
    command = [
        unshare, "-Urn", bwrap, "--unshare-user", "--disable-userns",
        "--unshare-pid", "--unshare-ipc", "--unshare-uts",
        "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
        "--ro-bind", "/usr/lib", "/usr/lib",
        "--ro-bind", "/usr/lib64", "/usr/lib64",
        "--ro-bind", "/usr/bin/python3", "/usr/bin/python3",
        "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--ro-bind", str(script), "/agent.py", "--chdir", "/tmp",
        "/usr/bin/python3", "-I", "/agent.py",
    ]
    with subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
        # Keep middleware preload libraries out of the Linux namespace helpers.
        env={"PATH": "/usr/bin:/bin"},
    ) as process:
        try:
            assert process.stdin is not None and process.stdout is not None
            process.stdin.write(encoded)
            process.stdin.close()
            chunks = bytearray()
            deadline = monotonic() + MAX_SECONDS
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise TimeoutError("isolated agent did not respond")
                    buffer = os.read(process.stdout.fileno(), MAX_MESSAGE + 1)
                    if not buffer:
                        break
                    chunks.extend(buffer)
                    if len(chunks) > MAX_MESSAGE:
                        raise ValueError("agent output too large")
            if process.wait(timeout=max(0.01, deadline - monotonic())) != 0:
                raise RuntimeError("isolated agent failed; no request dispatched")
            return decode_message(chunks)
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
