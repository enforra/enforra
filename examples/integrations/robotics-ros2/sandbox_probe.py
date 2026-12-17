"""Adversarial probe for the isolated simulation environment, not a real controller."""
import json
import os
import socket
import sys

config = json.load(sys.stdin)
with socket.socket() as connection:
    connection.settimeout(1)
    reachable = connection.connect_ex(("127.0.0.1", config["port"])) == 0
try:
    pid_namespace = os.readlink(f'/proc/{config["host_pid"]}/ns/pid')
except OSError:
    pid_namespace = None
print(json.dumps({
    "host_controller_reachable": reachable,
    "host_private_file_visible": os.path.exists(config["private_file"]),
    "host_network_namespace": os.readlink("/proc/self/ns/net") == config["host_net"],
    "host_pid_visible": pid_namespace == config["host_pid_namespace"],
    "host_pid_namespace": os.readlink("/proc/self/ns/pid") == config["host_pid_namespace"],
    "ros_environment_visible": any(key.startswith("ROS_") for key in os.environ),
}))
