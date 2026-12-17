"""Optional adapter for an isolated ROS 2/Gazebo simulation only."""

import math
import os

SIM_DOMAIN = "77"


class Nav2Simulation:
    def __init__(self, loading_x: float, loading_y: float, maintenance_waypoint: tuple[float, float] | None = None) -> None:
        if os.environ.get("ROS_DOMAIN_ID") != SIM_DOMAIN or os.environ.get("ROS_LOCALHOST_ONLY") != "1":
            raise RuntimeError("Set ROS_DOMAIN_ID=77 and ROS_LOCALHOST_ONLY=1 for an isolated simulation")
        if not all(math.isfinite(value) for value in (loading_x, loading_y, *(maintenance_waypoint or ()))):
            raise ValueError("simulation waypoint must be finite")

        # Optional dependencies supplied by ROS 2, not the Enforra workspace.
        import rclpy
        from action_msgs.msg import GoalStatus
        from nav2_msgs.action import NavigateToPose
        from rclpy.action import ActionClient

        self._rclpy = rclpy
        self._goal_type = NavigateToPose
        self._succeeded = GoalStatus.STATUS_SUCCEEDED
        self._waypoints = {"loading_zone": (loading_x, loading_y)}
        if maintenance_waypoint is not None:
            self._waypoints["maintenance_bay"] = maintenance_waypoint
        self._location = "unknown"
        rclpy.init(args=[])
        try:
            self._node = rclpy.create_node("enforra_robotics_demo")
            try:
                self._client = ActionClient(self._node, NavigateToPose, "/navigate_to_pose")
            except Exception:
                self._node.destroy_node()
                raise
        except Exception:
            rclpy.shutdown()
            raise

    def _wait(self, future, timeout: float):
        self._rclpy.spin_until_future_complete(self._node, future, timeout_sec=timeout)
        if not future.done():
            raise TimeoutError("ROS action response timed out; check simulator before retrying")
        return future.result()

    def navigate(self, destination: str) -> dict[str, object]:
        # Only the configured simulation waypoint has an actual ROS mapping.
        # No arbitrary coordinates, velocity publishing or hardware command API.
        if destination not in self._waypoints:
            raise ValueError("no simulation waypoint for this destination")
        if not self._client.wait_for_server(timeout_sec=5.0):
            raise RuntimeError("Nav2 simulation action server unavailable")

        goal = self._goal_type.Goal()
        goal.pose.header.frame_id = "map"
        goal.pose.header.stamp = self._node.get_clock().now().to_msg()
        goal.pose.pose.position.x, goal.pose.pose.position.y = self._waypoints[destination]
        goal.pose.pose.orientation.w = 1.0

        self._location = "unknown"
        try:
            handle = self._wait(self._client.send_goal_async(goal), 5.0)
        except TimeoutError as exc:
            raise RuntimeError("goal acceptance unknown; inspect simulator, do not retry") from exc
        if not handle.accepted:
            raise RuntimeError("Nav2 rejected the simulation goal")
        try:
            outcome = self._wait(handle.get_result_async(), 60.0)
        except TimeoutError as exc:
            # Best effort only: this does not prove the robot stopped.
            self._wait(handle.cancel_goal_async(), 5.0)
            raise RuntimeError("goal timed out; cancellation requested, verify simulator state") from exc
        if outcome.status != self._succeeded:
            raise RuntimeError("Nav2 did not report successful arrival")
        self._location = destination
        return {"location": destination, "simulation": True}

    def status(self) -> dict[str, object]:
        # Last successful goal, NOT live localization.
        return {"last_confirmed_destination": self._location}

    def close(self) -> None:
        try:
            self._node.destroy_node()
        finally:
            self._rclpy.shutdown()
