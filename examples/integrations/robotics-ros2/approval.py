"""Trusted single-process operator workflow for the simulation POC."""

from dataclasses import asdict, dataclass
from secrets import token_hex
from threading import Lock
from time import monotonic
from typing import Callable

from gateway import RobotGateway


@dataclass(frozen=True)
class Pending:
    request_id: str
    destination: str
    expires_at: float


class ApprovalCoordinator:
    """Serializes requests; approvals are immutable, bounded, expiring and single-use.

    The caller of resolve must be the authenticated local operator (not agent IPC).
    Pending actions intentionally do not survive process restart.
    """

    def __init__(
        self, gateway: RobotGateway, *, ttl: float = 120, limit: int = 32,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        if not 0 < ttl <= 300 or not 0 < limit <= 32:
            raise ValueError("invalid pending approval limits")
        self._gateway = gateway
        self._ttl, self._limit, self._clock = ttl, limit, clock
        self._pending: dict[str, Pending] = {}
        self._lock = Lock()

    def _expire(self) -> None:
        now = self._clock()
        for request_id in list(self._pending):
            if self._pending[request_id].expires_at <= now:
                del self._pending[request_id]

    def submit(self, payload: object) -> dict:
        with self._lock:
            self._expire()
            request_id = token_hex(16)
            result = self._gateway.request(payload, request_id=request_id)
            response = asdict(result)
            if result.status == "pending_approval":
                if payload != {"action": "navigate", "destination": "maintenance_bay"}:
                    raise RuntimeError("unexpected pending action; no dispatch")
                if len(self._pending) >= self._limit:
                    return {"status": "queue_full", "executed": False}
                self._pending[request_id] = Pending(
                    request_id, "maintenance_bay", self._clock() + self._ttl
                )
                response["request_id"] = request_id
            return response

    def pending(self) -> list[dict]:
        with self._lock:
            self._expire()
            return [
                {"request_id": p.request_id, "destination": p.destination,
                 "expires_in": max(0, int(p.expires_at - self._clock()))}
                for p in self._pending.values()
            ]

    def resolve(self, request_id: str, approved: bool) -> dict:
        if type(request_id) is not str or type(approved) is not bool:
            raise ValueError("invalid resolution")
        with self._lock:
            self._expire()
            # Remove before audit/dispatch: never replay after failure, crash or timeout.
            pending = self._pending.pop(request_id, None)
            if pending is None:
                return {"status": "not_pending", "executed": False}
            recorded = self._gateway.record_resolution(pending.request_id, approved)
            if not recorded.ok:
                return {"status": "resolution_not_recorded", "executed": False}
            if not approved:
                return {"status": "denied", "executed": False}
            return asdict(self._gateway.resume_maintenance(pending.request_id))
