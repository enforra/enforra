"""Application-owned action boundary; only validated high-level requests reach the SDK."""

from hashlib import sha256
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
        self._policy_path = POLICY
        self._policy_digest = self._digest()
        self._client = EnforraClient(
            policy_path=POLICY, audit_path=audit_path, agent="warehouse-agent"
        )
        self._assert_policy_unchanged()
        # Never run robot actions in observe mode, even if the demo config is edited.
        policy = self._client.policy_file
        if policy.mode != "enforce" or policy.observe_only:
            raise ValueError("robot demo requires enforce mode")
        if (policy.defaults or {}).get("decision") != "block":
            raise ValueError("robot demo requires default block")

    def _digest(self) -> str:
        return sha256(self._policy_path.read_bytes()).hexdigest()

    def _assert_policy_unchanged(self) -> None:
        if self._digest() != self._policy_digest:
            raise RuntimeError("policy changed; restart gateway and discard pending approvals")

    def request(self, request: object, *, request_id: str | None = None) -> ToolExecutionResult[dict[str, object]]:
        self._assert_policy_unchanged()
        context = {"request_id": request_id} if request_id else None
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
                    context=context,
                    handler=lambda: self._backend.navigate(destination),
                )
        if action == "status" and set(request) == {"action"}:
            return self._client.run_tool(
                tool_name="robot.status",
                args={},
                context=context,
                handler=self._backend.status,
            )
        return self._invalid("unsupported_action_or_arguments")

    def record_resolution(self, request_id: str, approved: bool) -> ToolExecutionResult[dict[str, object]]:
        """Trusted operator path, never exported as an agent request."""
        self._assert_policy_unchanged()
        return self._client.run_tool(
            agent="local-operator",
            tool_name="robot.approval.resolve",
            args={"request_id": request_id, "approved": approved},
            handler=lambda: {"recorded": True},
        )

    def resume_maintenance(self, request_id: str) -> ToolExecutionResult[dict[str, object]]:
        """Re-evaluate the exact pending action after the trusted operator decision."""
        self._assert_policy_unchanged()
        return self._client.run_tool(
            tool_name="robot.navigate",
            args={"destination": "maintenance_bay"},
            context={"request_id": request_id, "approval_verified": True},
            handler=lambda: self._backend.navigate("maintenance_bay"),
        )

    def _invalid(self, reason: str) -> ToolExecutionResult[dict[str, object]]:
        def must_not_execute() -> dict[str, object]:
            # A changed/misconfigured policy still cannot trigger any robot action.
            raise RuntimeError("invalid robot request cannot execute")

        return self._client.run_tool(
            tool_name="robot.invalid_request",
            args={"reason_code": reason},
            handler=must_not_execute,
        )
