"""Real ROS 2 action endpoint with a synthetic controller (NOT Gazebo or hardware)."""

import json
from pathlib import Path
import sys

import rclpy
from nav2_msgs.action import NavigateToPose
from rclpy.action import ActionServer
from rclpy.action.server import GoalResponse


def main() -> None:
    output = Path(sys.argv[1])
    rclpy.init(args=[])
    node = rclpy.create_node("enforra_sim_controller")

    def goal_callback(request):
        # A trusted lab endpoint records every accepted goal; no physical actuation.
        if request.pose.header.frame_id != "map":
            return GoalResponse.REJECT
        return GoalResponse.ACCEPT

    def execute(handle):
        pose = handle.request.pose.pose.position
        with output.open("a") as log:
            log.write(json.dumps({"x": pose.x, "y": pose.y}) + "\n")
        handle.succeed()
        return NavigateToPose.Result()

    server = ActionServer(node, NavigateToPose, "/navigate_to_pose", execute, goal_callback=goal_callback)
    try:
        print("CONTROLLER_READY", flush=True)
        rclpy.spin(node)
    finally:
        server.destroy()
        node.destroy_node()
        rclpy.try_shutdown()


if __name__ == "__main__":
    main()
