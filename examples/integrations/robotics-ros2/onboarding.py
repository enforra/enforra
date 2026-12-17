"""Read-only onboarding for operator-provided snapshots and isolated ROS graphs."""

import argparse
import json
import os
from hashlib import sha256
from math import isfinite
from pathlib import Path
from time import monotonic

from isolation import decode_message


def label(value):
    if (
        type(value) is not str
        or not value.strip()
        or len(value) > 128
        or not value.isprintable()
    ):
        raise ValueError("Invalid identity")
    return value


def number(value):
    if type(value) not in (float, int) or not isfinite(value) or abs(value) > 1e7:
        raise ValueError("Invalid measurement")
    return float(value)


def robot(fleet, unit, frame, x, y, yaw):
    return dict(
        fleet=label(fleet),
        unit=label(unit),
        frame=label(frame),
        pose=list(map(number, (x, y, yaw))),
        mode="snapshot only",
        dispatch=False,
    )


def import_fleet(kind, payload):
    if not isinstance(payload, dict):
        raise ValueError("Expected a state object")
    if kind == "rmf":
        entries = payload["robots"]
        if type(entries) is not list or not 1 <= len(entries) <= 500:
            raise ValueError("Invalid fleet")
        units = []
        for msg in entries:
            pos = msg["location"]
            units.append(
                robot(
                    payload["name"],
                    msg["name"],
                    pos["level_name"],
                    pos["x"],
                    pos["y"],
                    pos["yaw"],
                )
            )
        if len({r["unit"] for r in units}) != len(units):
            raise ValueError("Duplicate identity")
        return units
    if kind == "vda":
        pos = payload["agvPosition"]
        if pos.get("positionInitialized") is not True:
            raise ValueError("Uninitialized position")
        return [
            robot(
                payload["manufacturer"],
                payload["serialNumber"],
                pos["mapId"],
                pos["x"],
                pos["y"],
                pos["theta"],
            )
        ]
    raise ValueError("Unsupported format")


def coverage(graph):
    supported = {
        "nav2_msgs/action/ComputePathToPose": "planning only",
        "nav2_msgs/action/NavigateToPose": "separate simulation adapter",
        "geometry_msgs/msg/Twist": "direct motion",
        "geometry_msgs/msg/TwistStamped": "direct motion",
        "nav_msgs/msg/Odometry": "telemetry",
        "rmf_fleet_msgs/msg/FleetState": "snapshot import",
    }
    return [
        dict(
            name=name,
            interface=interface,
            capability=supported.get(interface, "unclassified"),
            enforced=False,
        )
        for name, types in graph
        for interface in types
    ]


def discover():
    if os.getenv("ROS_DOMAIN_ID") != "77" or os.getenv("ROS_LOCALHOST_ONLY") != "1":
        raise RuntimeError("Use isolated simulation domain 77")
    import rclpy
    from rclpy.action import get_action_names_and_types

    rclpy.init(args=[])
    node = rclpy.create_node(
        "enforra_read_only_inventory",
        start_parameter_services=False,
        enable_rosout=False,
    )
    try:
        deadline = monotonic() + 2
        while monotonic() < deadline:
            rclpy.spin_once(node, timeout_sec=0.1)
        return coverage(
            get_action_names_and_types(node)
            + node.get_topic_names_and_types()
            + node.get_service_names_and_types()
        )
    finally:
        node.destroy_node()
        rclpy.try_shutdown()


def verify(path, anchor):
    previous = "0" * 64
    count = 0
    with path.open() as stream:
        for count, line in enumerate(stream, 1):
            item = json.loads(line)
            received = item.pop("hash")
            if (
                item["previous"] != previous
                or item["sequence"] != count
                or sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
                != received
            ):
                raise ValueError("Journal mismatch")
            previous = received
    if not count or previous != anchor:
        raise ValueError("Unexpected final digest")
    return {"records": count, "matches_supplied_digest": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", choices=("rmf", "vda", "discover", "verify"))
    parser.add_argument("path", type=Path, nargs="?")
    parser.add_argument("--anchor")
    args = parser.parse_args()
    if args.task == "discover":
        value = discover()
    elif not args.path:
        parser.error("Supply a snapshot or journal")
    elif args.task == "verify":
        value = verify(args.path, args.anchor)
    else:
        with args.path.open("rb") as f:
            raw = f.read(1048577)
        if len(raw) > 1048576:
            raise ValueError("Snapshot too large")
        value = import_fleet(args.task, decode_message(raw))
    print(json.dumps(value, indent=2))


if __name__ == "__main__":
    main()
