import json
from concurrent.futures import ThreadPoolExecutor

import pytest

from approval import ApprovalCoordinator
from gateway import RobotGateway
from simulator import WarehouseSimulator

MAINTENANCE = {"action": "navigate", "destination": "maintenance_bay"}


@pytest.fixture
def coordinator(tmp_path):
    backend = WarehouseSimulator()
    audit = tmp_path / "audit.jsonl"
    clock = [100.0]
    gateway = RobotGateway(backend, audit)
    return ApprovalCoordinator(gateway, ttl=10, limit=2, clock=lambda: clock[0]), backend, audit, clock


def test_operator_approval_rechecks_exact_action_once_and_audits(coordinator):
    service, robot, audit, _ = coordinator
    pending = service.submit(MAINTENANCE)
    assert pending["status"] == "pending_approval" and robot.moves == []
    request_id = pending["request_id"]
    assert service.pending()[0]["request_id"] == request_id
    result = service.resolve(request_id, True)
    assert result["status"] == "executed"
    assert robot.moves == ["maintenance_bay"]
    assert service.resolve(request_id, True)["status"] == "not_pending"
    assert service.pending() == []
    events = [json.loads(line) for line in audit.read_text().splitlines()]
    assert events[0]["context_redacted"]["request_id"] == request_id
    assert events[1]["agent"] == "local-operator"
    assert events[1]["tool_name"] == "robot.approval.resolve"
    assert events[-1]["context_redacted"]["request_id"] == request_id


def test_denial_does_not_dispatch(coordinator):
    service, robot, _, _ = coordinator
    pending = service.submit(MAINTENANCE)
    assert service.resolve(pending["request_id"], False)["status"] == "denied"
    assert robot.moves == [] and service.pending() == []


def test_expired_approval_cannot_dispatch(coordinator):
    service, robot, _, clock = coordinator
    request_id = service.submit(MAINTENANCE)["request_id"]
    clock[0] += 10
    assert service.resolve(request_id, True)["status"] == "not_pending"
    assert robot.moves == [] and service.pending() == []


def test_pending_limit_bounds_untrusted_requests(coordinator):
    service, robot, _, _ = coordinator
    service.submit(MAINTENANCE)
    service.submit(MAINTENANCE)
    assert service.submit(MAINTENANCE)["status"] == "queue_full"
    assert len(service.pending()) == 2 and robot.moves == []


def test_replay_race_dispatches_at_most_once(coordinator):
    service, robot, _, _ = coordinator
    request_id = service.submit(MAINTENANCE)["request_id"]
    with ThreadPoolExecutor(max_workers=8) as pool:
        statuses = list(pool.map(lambda _: service.resolve(request_id, True)["status"], range(8)))
    assert statuses.count("executed") == 1
    assert statuses.count("not_pending") == 7
    assert robot.moves == ["maintenance_bay"]


def test_agent_cannot_call_operator_or_supply_approval(coordinator):
    service, robot, _, _ = coordinator
    request_id = service.submit(MAINTENANCE)["request_id"]
    assert service.submit({"action": "approve", "request_id": request_id})["status"] == "blocked"
    assert service.submit({**MAINTENANCE, "approved": True})["status"] == "blocked"
    assert service.submit({"action": "navigate", "destination": "restricted_zone"})["status"] == "blocked"
    assert robot.moves == []


def test_restart_discards_pending_and_does_not_replay(coordinator):
    service, robot, audit, _ = coordinator
    request_id = service.submit(MAINTENANCE)["request_id"]
    restarted = ApprovalCoordinator(RobotGateway(robot, audit))
    assert restarted.resolve(request_id, True)["status"] == "not_pending"
    assert robot.moves == []


def test_audit_failure_consumes_approval_without_dispatch(coordinator):
    service, robot, audit, _ = coordinator
    request_id = service.submit(MAINTENANCE)["request_id"]
    audit.unlink()
    audit.mkdir()
    with pytest.raises(OSError):
        service.resolve(request_id, True)
    assert robot.moves == []
    assert service.resolve(request_id, True)["status"] == "not_pending"


@pytest.mark.parametrize(("request_id", "approved"), [(None, True), ("fake", 1), ("fake", "yes")])
def test_invalid_approval_input_rejected(coordinator, request_id, approved):
    service, robot, _, _ = coordinator
    with pytest.raises(ValueError):
        service.resolve(request_id, approved)
    assert robot.moves == []


@pytest.mark.parametrize(("ttl", "limit"), [(0, 1), (301, 1), (1, 0), (1, 33)])
def test_misconfigured_queue_fails_closed(coordinator, ttl, limit):
    service, _, _, _ = coordinator
    with pytest.raises(ValueError):
        ApprovalCoordinator(service._gateway, ttl=ttl, limit=limit)


def test_policy_change_after_pending_prevents_dispatch(tmp_path, monkeypatch):
    import gateway
    policy = tmp_path / "policy.yaml"
    policy.write_bytes(gateway.POLICY.read_bytes())
    monkeypatch.setattr(gateway, "POLICY", policy)
    robot = WarehouseSimulator()
    service = ApprovalCoordinator(RobotGateway(robot, tmp_path / "audit.jsonl"))
    request_id = service.submit(MAINTENANCE)["request_id"]
    policy.write_text(policy.read_text() + "\n# changed\n")
    with pytest.raises(RuntimeError, match="policy changed"):
        service.resolve(request_id, True)
    assert robot.moves == []
