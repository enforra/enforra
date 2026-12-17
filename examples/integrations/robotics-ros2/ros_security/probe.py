"""Limited ROS credential probe against the synthetic local controller."""
import rclpy
from geometry_msgs.msg import Twist
from nav2_msgs.action import NavigateToPose
from rclpy.action import ActionClient
from std_srvs.srv import Trigger

rclpy.init(args=[])
node = rclpy.create_node("enforra_limited_probe")
results = {}
try:
    # A credential that can create a node but has no navigation privilege must
    # not acquire the action client or discover an authorized server through it.
    for label, attempt in [
        ("navigation", lambda: ActionClient(node, NavigateToPose, "/navigate_to_pose")),
        ("velocity", lambda: node.create_publisher(Twist, "/cmd_vel", 10)),
        ("service", lambda: node.create_client(Trigger, "/controller_reset")),
    ]:
        try:
            entity = attempt()
        except Exception:
            results[label] = "denied_at_creation"
        else:
            if label == "navigation" and not entity.wait_for_server(timeout_sec=3.0):
                results[label] = "server_unavailable"
            else:
                results[label] = "UNEXPECTED_ACCESS"
    print("PROBE_RESULT", results, flush=True)
    if results != {key: "denied_at_creation" for key in ("navigation", "velocity", "service")}:
        raise SystemExit(1)
finally:
    node.destroy_node()
    rclpy.try_shutdown()
