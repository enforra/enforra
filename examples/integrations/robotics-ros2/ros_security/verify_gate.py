"""Real SDK + real ROS action transport against the synthetic lab controller."""

from pathlib import Path
import sys

from approval import ApprovalCoordinator
from gateway import RobotGateway
from nav2_simulation import Nav2Simulation

backend = Nav2Simulation(1.0, 0.5, (2.0, 1.0))
try:
    coordinator = ApprovalCoordinator(RobotGateway(backend, Path(sys.argv[1])))
    restricted = coordinator.submit({"action": "navigate", "destination": "restricted_zone"})
    assert restricted["status"] == "blocked"
    allow = coordinator.submit({"action": "navigate", "destination": "loading_zone"})
    assert allow["ok"], allow
    pending = coordinator.submit({"action": "navigate", "destination": "maintenance_bay"})
    assert pending["status"] == "pending_approval"
    assert coordinator.resolve(pending["request_id"], True)["status"] == "executed"
    assert coordinator.resolve(pending["request_id"], True)["status"] == "not_pending"
    print("GATEWAY_RESULT: two allowed ROS goals, blocked restricted request, single-use approval", flush=True)
finally:
    backend.close()
