"""Run a dedicated Nav2 global planner with an explicit start from simulation."""

import os
import subprocess
from pathlib import Path

OBSTACLES = [(-2.25, 2.25, 0, 5), (-8, -7, -5, 5), (7, 8, -5, 5)]
STATIONS = {"loading_zone": (-5.0, 2.0), "maintenance_bay": (5.0, 2.0)}


class Planner:
    def __init__(self):
        if os.getenv("ROS_DOMAIN_ID") != "77" or os.getenv("ROS_LOCALHOST_ONLY") != "1":
            raise RuntimeError("Isolated ROS simulation required")
        import rclpy
        from ament_index_python.packages import get_package_prefix
        from geometry_msgs.msg import TransformStamped
        from lifecycle_msgs.srv import ChangeState
        from nav2_msgs.action import ComputePathToPose
        from nav_msgs.msg import OccupancyGrid
        from rclpy.action import ActionClient
        from rclpy.qos import DurabilityPolicy, QoSProfile
        from tf2_ros import StaticTransformBroadcaster

        self.ros, self.action = rclpy, ComputePathToPose
        rclpy.init(args=[])
        self.node = rclpy.create_node("enforra_lab_map")
        exe = (
            Path(get_package_prefix("nav2_planner")) / "lib/nav2_planner/planner_server"
        )
        self.server = subprocess.Popen(
            [
                str(exe),
                "--ros-args",
                "--params-file",
                str(Path(__file__).with_name("planner.yaml")),
            ],
            stdout=subprocess.DEVNULL,
            env={k: v for k, v in os.environ.items() if not k.startswith("ENFORRA_")},
        )
        try:
            qos = QoSProfile(depth=1, durability=DurabilityPolicy.TRANSIENT_LOCAL)
            self.pub = self.node.create_publisher(OccupancyGrid, "/map", qos)
            grid = OccupancyGrid()
            grid.header.frame_id = "map"
            grid.header.stamp = self.node.get_clock().now().to_msg()
            grid.info.width, grid.info.height, grid.info.resolution = 160, 100, 0.1
            grid.info.origin.position.x, grid.info.origin.position.y = -8.0, -5.0
            grid.info.origin.orientation.w = 1.0
            grid.data = [
                100
                if any(
                    l <= i * 0.1 - 7.95 <= r and b <= j * 0.1 - 4.95 <= t
                    for l, r, b, t in OBSTACLES
                )
                else 0
                for j in range(100)
                for i in range(160)
            ]
            self.pub.publish(grid)
            # Fixed costmap reference only. Every request supplies the actual simulated pose.
            self.tf = StaticTransformBroadcaster(self.node)
            tf = TransformStamped()
            tf.header = grid.header
            tf.child_frame_id = "base_link"
            tf.transform.rotation.w = 1.0
            tf.transform.translation.x, tf.transform.translation.y = -5.0, -3.0
            self.tf.sendTransform(tf)
            lifecycle = self.node.create_client(
                ChangeState, "/planner_server/change_state"
            )
            if not lifecycle.wait_for_service(timeout_sec=8):
                raise RuntimeError("Nav2 lifecycle unavailable")
            for transition in (1, 3):
                req = ChangeState.Request()
                req.transition.id = transition
                if not self.wait(lifecycle.call_async(req)).success:
                    raise RuntimeError("Nav2 activation failed")
            self.client = ActionClient(
                self.node, ComputePathToPose, "/compute_path_to_pose"
            )
            if not self.client.wait_for_server(timeout_sec=5):
                raise RuntimeError("Planner action unavailable")
        except BaseException:
            self.close()
            raise

    def wait(self, future):
        self.ros.spin_until_future_complete(self.node, future, timeout_sec=10)
        if not future.done():
            raise TimeoutError("Planner deadline")
        return future.result()

    def route(self, start, destination):
        goal = self.action.Goal()
        goal.use_start, goal.planner_id = True, "GridBased"
        for pose, point in [(goal.start, start), (goal.goal, STATIONS[destination])]:
            pose.header.frame_id = "map"
            pose.pose.orientation.w = 1.0
            pose.pose.position.x, pose.pose.position.y = map(float, point)
        handle = self.wait(self.client.send_goal_async(goal))
        if not handle.accepted:
            raise RuntimeError("Planner refused")
        result = self.wait(handle.get_result_async())
        if (
            result.status != 4
            or result.result.error_code
            or not result.result.path.poses
        ):
            raise RuntimeError("No valid route")
        return [
            (p.pose.position.x, p.pose.position.y) for p in result.result.path.poses
        ]

    def close(self):
        self.server.terminate()
        try:
            self.server.wait(3)
        except subprocess.TimeoutExpired:
            self.server.kill()
            self.server.wait()
        self.node.destroy_node()
        self.ros.try_shutdown()
