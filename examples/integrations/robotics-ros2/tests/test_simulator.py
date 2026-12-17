from simulator import WarehouseSimulator


def test_initial_state():
    assert WarehouseSimulator().status() == {"location": "charging_station", "completed_moves": 0}


def test_navigation_updates_location_and_history():
    robot = WarehouseSimulator()
    assert robot.navigate("loading_zone") == {"location": "loading_zone", "simulation": True}
    assert robot.moves == ["loading_zone"]
    assert robot.status() == {"location": "loading_zone", "completed_moves": 1}
