"""In-memory simulator: no ROS installation, hardware or model requests required."""


class WarehouseSimulator:
    def __init__(self) -> None:
        self.location = "charging_station"
        self.moves: list[str] = []

    def navigate(self, destination: str) -> dict[str, object]:
        self.location = destination
        self.moves.append(destination)
        return {"location": destination, "simulation": True}

    def status(self) -> dict[str, object]:
        return {"location": self.location, "completed_moves": len(self.moves)}
