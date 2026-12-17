"""Verify an unsecured participant cannot discover the secured synthetic endpoint."""
import rclpy
from nav2_msgs.action import NavigateToPose
from rclpy.action import ActionClient

rclpy.init(args=[])
node = rclpy.create_node("enforra_uncredentialed_probe")
try:
    client = ActionClient(node, NavigateToPose, "/navigate_to_pose")
    if client.wait_for_server(timeout_sec=5.0):
        raise RuntimeError("unexpected access: unsecured client discovered the secured action server")
    print("UNAUTHENTICATED_PARTICIPANT: secured action server unavailable", flush=True)
finally:
    node.destroy_node()
    rclpy.try_shutdown()
