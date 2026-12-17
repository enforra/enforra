"""Transport contract tests with mock ROS objects; not a real ROS/Gazebo run."""

import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from nav2_simulation import Nav2Simulation


def future(result=None, done=True):
    return SimpleNamespace(done=lambda: done, result=lambda: result)


@pytest.fixture
def ros(monkeypatch):
    monkeypatch.setenv("ROS_DOMAIN_ID", "77")
    monkeypatch.setenv("ROS_LOCALHOST_ONLY", "1")
    runtime = MagicMock()
    node = runtime.create_node.return_value
    client = MagicMock()
    client.wait_for_server.return_value = True
    handle = MagicMock()
    handle.accepted = True
    handle.get_result_async.return_value = future(SimpleNamespace(status=4))
    handle.cancel_goal_async.return_value = future()
    client.send_goal_async.return_value = future(handle)
    goal = SimpleNamespace(pose=SimpleNamespace(
        header=SimpleNamespace(),
        pose=SimpleNamespace(position=SimpleNamespace(), orientation=SimpleNamespace()),
    ))
    monkeypatch.setitem(sys.modules, "rclpy", runtime)
    monkeypatch.setitem(sys.modules, "rclpy.action", SimpleNamespace(ActionClient=lambda *_: client))
    monkeypatch.setitem(sys.modules, "action_msgs.msg", SimpleNamespace(
        GoalStatus=SimpleNamespace(STATUS_SUCCEEDED=4)
    ))
    monkeypatch.setitem(sys.modules, "nav2_msgs.action", SimpleNamespace(
        NavigateToPose=SimpleNamespace(Goal=lambda: goal)
    ))
    return runtime, node, client, handle, goal


@pytest.mark.parametrize(
    ("variable", "value"),
    [("ROS_DOMAIN_ID", "0"), ("ROS_LOCALHOST_ONLY", "0")],
)
def test_requires_dedicated_local_simulation_configuration(ros, monkeypatch, variable, value):
    monkeypatch.setenv(variable, value)
    with pytest.raises(RuntimeError, match="isolated simulation"):
        Nav2Simulation(0.0, 0.0)
    ros[0].init.assert_not_called()


@pytest.mark.parametrize("coordinate", [float("nan"), float("inf"), float("-inf")])
def test_rejects_nonfinite_waypoint(ros, coordinate):
    with pytest.raises(ValueError, match="finite"):
        Nav2Simulation(coordinate, 0.0)
    ros[0].init.assert_not_called()


def test_sends_only_configured_pose_and_reports_success(ros):
    runtime, node, client, handle, goal = ros
    adapter = Nav2Simulation(1.5, -0.5)
    assert adapter.status()["last_confirmed_destination"] == "unknown"
    assert adapter.navigate("loading_zone") == {"location": "loading_zone", "simulation": True}
    assert goal.pose.header.frame_id == "map"
    assert (goal.pose.pose.position.x, goal.pose.pose.position.y) == (1.5, -0.5)
    assert goal.pose.pose.orientation.w == 1.0
    client.send_goal_async.assert_called_once_with(goal)
    handle.get_result_async.assert_called_once()
    assert adapter.status()["last_confirmed_destination"] == "loading_zone"
    adapter.close()
    node.destroy_node.assert_called_once()
    runtime.shutdown.assert_called_once()


def test_other_destinations_have_no_ros_mapping(ros):
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(ValueError, match="no simulation waypoint"):
        adapter.navigate("restricted_zone")
    ros[2].send_goal_async.assert_not_called()


def test_missing_server_no_goal_sent(ros):
    ros[2].wait_for_server.return_value = False
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(RuntimeError, match="server unavailable"):
        adapter.navigate("loading_zone")
    ros[2].send_goal_async.assert_not_called()


def test_rejected_goal_is_not_reported_as_success(ros):
    ros[3].accepted = False
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(RuntimeError, match="rejected"):
        adapter.navigate("loading_zone")
    assert adapter.status()["last_confirmed_destination"] == "unknown"
    ros[3].get_result_async.assert_not_called()


def test_failed_result_is_not_reported_as_success(ros):
    ros[3].get_result_async.return_value = future(SimpleNamespace(status=6))
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(RuntimeError, match="did not report"):
        adapter.navigate("loading_zone")
    assert adapter.status()["last_confirmed_destination"] == "unknown"


def test_unknown_goal_acceptance_is_not_retried(ros):
    ros[2].send_goal_async.return_value = future(done=False)
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(RuntimeError, match="acceptance unknown"):
        adapter.navigate("loading_zone")
    ros[2].send_goal_async.assert_called_once()
    assert adapter.status()["last_confirmed_destination"] == "unknown"


def test_result_timeout_requests_cancellation_without_claiming_stop(ros):
    ros[3].get_result_async.return_value = future(done=False)
    adapter = Nav2Simulation(0.0, 0.0)
    with pytest.raises(RuntimeError, match="verify simulator state"):
        adapter.navigate("loading_zone")
    ros[3].cancel_goal_async.assert_called_once()
    assert adapter.status()["last_confirmed_destination"] == "unknown"


def test_node_creation_failure_shuts_down_ros(ros):
    ros[0].create_node.side_effect = RuntimeError("node failure")
    with pytest.raises(RuntimeError, match="node failure"):
        Nav2Simulation(0.0, 0.0)
    ros[0].shutdown.assert_called_once()


def test_action_client_creation_failure_destroys_node(ros, monkeypatch):
    def fail(*_):
        raise RuntimeError("client failure")
    monkeypatch.setitem(sys.modules, "rclpy.action", SimpleNamespace(ActionClient=fail))
    with pytest.raises(RuntimeError, match="client failure"):
        Nav2Simulation(0.0, 0.0)
    ros[1].destroy_node.assert_called_once()
    ros[0].shutdown.assert_called_once()


def test_gateway_uses_real_policy_before_sending_ros_goals(ros, tmp_path):
    from gateway import RobotGateway
    adapter = Nav2Simulation(1.0, 2.0)
    gateway = RobotGateway(adapter, tmp_path / "audit.jsonl")
    blocked = gateway.request({"action": "navigate", "destination": "restricted_zone"})
    pending = gateway.request({"action": "navigate", "destination": "maintenance_bay"})
    assert not blocked.executed and not pending.executed
    ros[2].send_goal_async.assert_not_called()
    allowed = gateway.request({"action": "navigate", "destination": "loading_zone"})
    assert allowed.ok and allowed.executed
    ros[2].send_goal_async.assert_called_once()


def test_approved_maintenance_maps_only_to_trusted_waypoint(ros):
    _, _, client, _, goal = ros
    adapter = Nav2Simulation(1.5, -0.5, (2.0, 3.0))
    result = adapter.navigate("maintenance_bay")
    assert result["location"] == "maintenance_bay"
    assert (goal.pose.pose.position.x, goal.pose.pose.position.y) == (2.0, 3.0)
    client.send_goal_async.assert_called_once_with(goal)


def test_nonfinite_maintenance_waypoint_rejected(ros):
    with pytest.raises(ValueError, match="finite"):
        Nav2Simulation(0.0, 0.0, (float("nan"), 1.0))
    ros[0].init.assert_not_called()
