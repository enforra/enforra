import json
from pathlib import Path

import pytest

import gateway as gateway_module
from gateway import RobotGateway
from simulator import WarehouseSimulator


@pytest.fixture
def robot(tmp_path):
    simulator = WarehouseSimulator()
    audit = tmp_path / "audit.jsonl"
    return RobotGateway(simulator, audit), simulator, audit


def read_audit(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


@pytest.mark.parametrize(
    ("destination", "decision", "status", "executed"),
    [
        ("loading_zone", "allow", "executed", True),
        ("restricted_zone", "block", "blocked", False),
        ("maintenance_bay", "require_approval", "pending_approval", False),
    ],
)
def test_navigation_decisions_precede_side_effects(robot, destination, decision, status, executed):
    gateway, simulator, audit = robot
    result = gateway.request({"action": "navigate", "destination": destination})
    assert (result.decision, result.status, result.executed) == (decision, status, executed)
    assert simulator.moves == ([destination] if executed else [])
    events = read_audit(audit)
    assert events[-1]["status"] == status
    assert events[-1]["decision"] == decision
    assert events[-1]["args_redacted"]["destination"] == destination
    if executed:
        assert events[0]["status"] == "decision_logged"


def test_status_is_log_only_and_does_not_move(robot):
    gateway, simulator, audit = robot
    result = gateway.request({"action": "status"})
    assert result.decision == "log_only" and result.executed
    assert result.result == {"location": "charging_station", "completed_moves": 0}
    assert simulator.moves == []
    assert read_audit(audit)[-1]["status"] == "logged"


@pytest.mark.parametrize(
    "payload",
    [
        None, "", [], {}, {"action": None}, {"action": ["navigate"]},
        {"action": "navigate"}, {"action": "navigate", "destination": ""},
        {"action": "navigate", "destination": "LOADING_ZONE"},
        {"action": "navigate", "destination": None},
        {"action": "navigate", "destination": ["loading_zone"]},
        {"action": "navigate", "destination": 1},
        {"action": "navigate", "destination": "unknown"},
        {"action": "publish_velocity"},
        {"action": "navigate", "destination": "loading_zone", "x": 100},
        {"action": "navigate", "destination": "maintenance_bay", "approved": True},
        {"action": "navigate", "destination": "restricted_zone", "agent": "operator"},
        {"action": "navigate", "destination": "maintenance_bay", "context": {"approved": True}},
        {"action": "status", "handler": "navigate"},
    ],
)
def test_unknown_and_forged_requests_are_blocked_without_motion(robot, payload):
    gateway, simulator, audit = robot
    result = gateway.request(payload)
    assert result.decision == "block" and not result.executed
    assert simulator.moves == []
    assert read_audit(audit)[-1]["tool_name"] == "robot.invalid_request"


def test_repeated_pending_actions_do_not_advance(robot):
    gateway, simulator, _ = robot
    for _ in range(3):
        result = gateway.request({"action": "navigate", "destination": "maintenance_bay"})
        assert result.status == "pending_approval"
    assert simulator.moves == []


def test_unknown_payload_is_not_written_to_audit(robot):
    gateway, _, audit = robot
    gateway.request({"action": "status", "unexpected": "dummy-confidential-value"})
    assert "dummy-confidential-value" not in audit.read_text()


def test_decision_audit_failure_prevents_motion(robot):
    gateway, simulator, audit = robot
    audit.mkdir()  # Audit writer cannot write to a directory.
    with pytest.raises(OSError):
        gateway.request({"action": "navigate", "destination": "loading_zone"})
    assert simulator.moves == []


def test_backend_failure_is_reported(robot, monkeypatch):
    gateway, simulator, audit = robot
    def fail(_destination):
        raise RuntimeError("simulator unavailable")
    monkeypatch.setattr(simulator, "navigate", fail)
    result = gateway.request({"action": "navigate", "destination": "loading_zone"})
    assert result.status == "failed" and not result.ok
    assert read_audit(audit)[-1]["status"] == "failed"


@pytest.mark.parametrize(
    "replacement",
    [
        ("mode: enforce", "mode: observe"),
        ("mode: enforce", "mode: enforce\nobserve_only: true"),
        ("decision: block", "decision: allow"),
    ],
)
def test_unsafe_policy_configuration_rejected(tmp_path, monkeypatch, replacement):
    path = tmp_path / "policy.yaml"
    path.write_text(Path(gateway_module.POLICY).read_text().replace(*replacement, 1))
    monkeypatch.setattr(gateway_module, "POLICY", path)
    with pytest.raises(ValueError):
        RobotGateway(WarehouseSimulator(), tmp_path / "audit.jsonl")
