import pytest

from planner import Planner


@pytest.mark.parametrize(("domain", "local"), [("0", "1"), ("77", "0")])
def test_lab_isolation_required(monkeypatch, domain, local):
    monkeypatch.setenv("ROS_DOMAIN_ID", domain)
    monkeypatch.setenv("ROS_LOCALHOST_ONLY", local)
    with pytest.raises(RuntimeError):
        Planner()
