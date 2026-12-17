import os
from pathlib import Path
import socket

import pytest

import isolation

BASE = Path(__file__).resolve().parents[1]


def test_real_linux_isolation_blocks_host_controller_and_private_files(tmp_path, monkeypatch):
    private = tmp_path / "private-test-file"
    private.write_text("synthetic test marker")
    monkeypatch.setenv("ROS_PRIVATE_MARKER", "synthetic")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        result = isolation.run_agent(BASE / "sandbox_probe.py", {
            "port": listener.getsockname()[1],
            "private_file": str(private),
            "host_net": os.readlink("/proc/self/ns/net"),
            "host_pid": os.getpid(),
            "host_pid_namespace": os.readlink("/proc/self/ns/pid"),
        })
    assert result == {
        "host_controller_reachable": False, "host_private_file_visible": False,
        "host_network_namespace": False, "host_pid_visible": False, "host_pid_namespace": False,
        "ros_environment_visible": False,
    }


def test_agent_returns_one_bounded_request():
    assert isolation.run_agent(BASE / "agent_example.py", {"action": "status"}) == {"action": "status"}


@pytest.mark.parametrize("body", [
    'print(\'{"action":"status","action":"navigate"}\')',
    'print("[]\u005cn[]")',
    'print("x" * 5000)',
    'print(\'{"value":NaN}\')',
])
def test_invalid_protocol_never_yields_a_request(tmp_path, body):
    script = tmp_path / "agent.py"
    script.write_text(body)
    with pytest.raises(ValueError):
        isolation.run_agent(script, {})


def test_missing_sandbox_fails_closed(monkeypatch):
    monkeypatch.setattr(isolation.shutil, "which", lambda _: None)
    with pytest.raises(RuntimeError, match="no unisolated fallback"):
        isolation.run_agent(BASE / "agent_example.py", {})


def test_input_limit_enforced_before_launch():
    with pytest.raises(ValueError, match="input too large"):
        isolation.run_agent(BASE / "agent_example.py", "x" * 5000)


def test_nonzero_process_exit_not_dispatched(tmp_path):
    script = tmp_path / "agent.py"
    script.write_text("raise SystemExit(1)")
    with pytest.raises(RuntimeError, match="failed"):
        isolation.run_agent(script, {})


def test_hung_agent_terminated(tmp_path, monkeypatch):
    monkeypatch.setattr(isolation, "MAX_SECONDS", 0.2)
    script = tmp_path / "agent.py"
    script.write_text("import time; time.sleep(5)")
    with pytest.raises(TimeoutError):
        isolation.run_agent(script, {})


def test_namespace_helpers_do_not_inherit_middleware_loader(monkeypatch):
    original = isolation.subprocess.Popen
    seen = []

    def observe(*args, **kwargs):
        seen.append(kwargs.get("env"))
        return original(*args, **kwargs)

    monkeypatch.setattr(isolation.subprocess, "Popen", observe)
    monkeypatch.setenv("LD_PRELOAD", "unused-test-library.so")
    assert isolation.run_agent(BASE / "agent_example.py", {"action": "status"}) == {"action": "status"}
    assert seen == [{"PATH": "/usr/bin:/bin"}]
