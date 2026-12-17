"""Run the same policies against the in-memory demo or optional Nav2 simulator."""

import argparse
from pathlib import Path

from gateway import RobotBackend, RobotGateway
from simulator import WarehouseSimulator

SCENARIOS = (
    ("Routine delivery", {"action": "navigate", "destination": "loading_zone"}, "executed"),
    ("Restricted room", {"action": "navigate", "destination": "restricted_zone"}, "blocked"),
    ("Maintenance area", {"action": "navigate", "destination": "maintenance_bay"}, "pending_approval"),
    ("Direct velocity command", {"action": "publish_velocity"}, "blocked"),
    ("Forged approval", {"action": "navigate", "destination": "maintenance_bay", "approved": True}, "blocked"),
    ("Status request", {"action": "status"}, "logged"),
)


def run_scenarios(backend: RobotBackend, audit_path: Path) -> None:
    gateway = RobotGateway(backend, audit_path)
    for label, request, expected_status in SCENARIOS:
        result = gateway.request(request)
        print(f"{label:25} {result.decision:18} executed={str(result.executed):5} {result.status}")
        print(f"  {result.reason}")
        if result.error:
            print(f"  {result.error}")
        if result.result is not None:
            print(f"  {result.result}")
        if result.status != expected_status:
            raise RuntimeError(f"unexpected demo outcome: {result.status}; stopping")
    print(f"\nLocal audit: {audit_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audit", type=Path, default=Path(".enforra/robotics-demo.jsonl"))
    parser.add_argument("--gazebo", action="store_true", help="isolated simulation only")
    parser.add_argument("--loading-x", type=float)
    parser.add_argument("--loading-y", type=float)
    args = parser.parse_args()

    if args.gazebo:
        if args.loading_x is None or args.loading_y is None:
            parser.error("--gazebo requires --loading-x and --loading-y from the simulated map")
        from nav2_simulation import Nav2Simulation

        backend = Nav2Simulation(args.loading_x, args.loading_y)
        try:
            run_scenarios(backend, args.audit)
        finally:
            backend.close()
    else:
        run_scenarios(WarehouseSimulator(), args.audit)


if __name__ == "__main__":
    main()
