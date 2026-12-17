import pytest

from onboarding import coverage, import_fleet


def test_rmf_snapshot_has_no_control():
    msg = dict(
        name="fleet",
        robots=[dict(name="07", location=dict(level_name="L1", x=1, y=2, yaw=0))],
    )
    assert import_fleet("rmf", msg)[0]["dispatch"] is False
    msg["robots"] *= 2
    with pytest.raises(ValueError):
        import_fleet("rmf", msg)


def test_vda_requires_initialized_position():
    msg = dict(
        serialNumber="08",
        manufacturer="lab",
        agvPosition=dict(mapId="A", x=1, y=2, theta=0.1),
    )
    with pytest.raises(ValueError):
        import_fleet("vda", msg)
    msg["agvPosition"]["positionInitialized"] = True
    assert import_fleet("vda", msg)[0]["pose"] == [1, 2, 0.1]
    msg["agvPosition"]["theta"] = float("nan")
    with pytest.raises(ValueError):
        import_fleet("vda", msg)


def test_no_unearned_coverage():
    report = coverage(
        [("/velocity", ["geometry_msgs/msg/Twist"]), ("/unrecognized", ["Other"])]
    )
    assert report[0]["capability"] == "direct motion"
    assert not any(r["enforced"] for r in report)
    assert report[1]["capability"] == "unclassified"
