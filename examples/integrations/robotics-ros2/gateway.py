"""Application-owned action boundary; only validated high-level requests reach the SDK."""

from pathlib import Path
from typing import Protocol

from enforra import EnforraClient, ToolExecutionResult

POLICY = Path(__file__).with_name("policy.yaml")
DESTINATIONS = ("loading_zone", "restricted_zone", "maintenance_bay")


class RobotBackend(Protocol):
    def navigate(self, destination: str) -> dict[str, object]: ...

    def status(self) -> dict[str, object]: ...


class RobotGateway:
    def __init__(self, backend: RobotBackend, audit_path: Path) -> None:
        self._backend = backend
        self._client = EnforraClient(
            policy_path=POLICY, audit_path=audit_path, agent="warehouse-agent"
        )
        # Never run robot actions in observe mode, even if the demo config is edited.
        policy = self._client.policy_file
        if policy.mode != "enforce" or policy.observe_only:
            raise ValueError("robot demo requires enforce mode")
        if (policy.defaults or {}).get("decision") != "block":
            raise ValueError("robot demo requires default block")

    def request(self, request: object) -> ToolExecutionResult[dict[str, object]]:
        # Exact input shape: caller cannot supply identity, approval, context, poses,
        # arbitrary tool names or callbacks. Do not put unknown input in audit logs.
        if not isinstance(request, dict):
            return self._invalid("invalid_request")
        action = request.get("action")
        if action == "navigate" and set(request) == {"action", "destination"}:
            destination = request["destination"]
            if type(destination) is str and destination in DESTINATIONS:
                return self._client.run_tool(
                    tool_name="robot.navigate",
                    args={"destination": destination},
                    handler=lambda: self._backend.navigate(destination),
                )
        if action == "status" and set(request) == {"action"}:
            return self._client.run_tool(
                tool_name="robot.status",
                args={},
                handler=self._backend.status,
            )
        return self._invalid("unsupported_action_or_arguments")

    def _invalid(self, reason: str) -> ToolExecutionResult[dict[str, object]]:
        def must_not_execute() -> dict[str, object]:
            # A changed/misconfigured policy still cannot trigger any robot action.
            raise RuntimeError("invalid robot request cannot execute")

        return self._client.run_tool(
            tool_name="robot.invalid_request",
            args={"reason_code": reason},
            handler=must_not_execute,
        )
