import pytest

from demo import run_scenarios
from simulator import WarehouseSimulator


def test_full_demo_only_dispatches_one_navigation(tmp_path, capsys):
    robot = WarehouseSimulator()
    run_scenarios(robot, tmp_path / "audit.jsonl")
    assert robot.moves == ["loading_zone"]
    output = capsys.readouterr().out
    assert "pending_approval" in output and "blocked" in output
    assert "logged" in output


def test_demo_stops_on_failed_dispatch(tmp_path, monkeypatch):
    robot = WarehouseSimulator()

    def fail(_destination):
        raise RuntimeError("simulator unavailable")

    monkeypatch.setattr(robot, "navigate", fail)
    with pytest.raises(RuntimeError, match="unexpected demo outcome"):
        run_scenarios(robot, tmp_path / "audit.jsonl")
    assert robot.moves == []
