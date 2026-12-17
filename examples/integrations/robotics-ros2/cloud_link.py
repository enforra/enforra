"""Explicit opt-in to project-scoped Enforra Cloud APIs for simulation only."""

import json
import re
from http.client import HTTPSConnection
from urllib.parse import urlsplit


class Cloud:
    def __init__(self, base, key):
        u = urlsplit(base)
        if (
            u.scheme != "https"
            or not u.hostname
            or u.username is not None
            or u.path not in ("", "/")
            or u.query
            or u.fragment
            or not key
        ):
            raise ValueError("Supply an HTTPS project API origin and key")
        self.host, self.port, self.key = u.hostname, u.port, key

    def call(self, path, body=None):
        conn = HTTPSConnection(self.host, self.port, timeout=4)
        try:
            conn.request(
                "GET" if body is None else "POST",
                "/v1/" + path,
                None if body is None else json.dumps(body),
                {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + self.key,
                },
            )
            reply = conn.getresponse()
            if not 200 <= reply.status < 300:
                raise RuntimeError("Cloud request refused")
            data = json.loads(reply.read(131073))
            if not isinstance(data, dict):
                raise ValueError("Bad response")
            return data
        except Exception:
            raise RuntimeError("Cloud transaction unavailable") from None
        finally:
            conn.close()

    def register(self):
        self.call(
            "agent-capabilities/register",
            {
                "source": "sdk",
                "agent": {
                    "key": "warehouse-agent",
                    "name": "Warehouse simulation",
                    "purpose": "Review simulated delivery and maintenance jobs",
                    "environment": "staging",
                },
                "tools": [
                    {
                        "name": "robot.navigate",
                        "displayName": "Simulated navigation",
                        "system": "Robotics",
                        "description": "Request a named warehouse destination",
                        "sideEffect": "write",
                        "dataTouched": ["simulation"],
                        "environment": "staging",
                    }
                ],
            },
        )

    def decide(self, args):
        result = self.call(
            "decide",
            {
                "agent_key": "warehouse-agent",
                "action": "robot.navigate",
                "tool_name": "robot.navigate",
                "args_summary": args,
                "context": {
                    "environment": "staging",
                    "connector_type": "sdk",
                    "simulation": True,
                },
            },
        )
        event = result.get("runtime_event_id")
        if not isinstance(event, str) or not re.fullmatch(
            r"[a-zA-Z0-9_-]{1,128}", event
        ):
            raise RuntimeError("Missing cloud event")
        if result.get("enforcement_mode") != "enforce":
            raise RuntimeError("Cloud enforcement required")
        if result.get("decision") == "allow" and result.get("should_execute") is True:
            return event, None
        digest = result.get("approval_binding_digest")
        if (
            result.get("decision") == "require_approval"
            and result.get("should_execute") is False
            and isinstance(digest, str)
            and re.fullmatch("[a-f0-9]{64}", digest)
        ):
            return event, digest
        raise RuntimeError("Cloud blocked the job")

    def claim(self, event, digest):
        state = self.call(f"decide/{event}/status")
        if (
            state.get("runtime_event_id") != event
            or state.get("approval_binding_digest") != digest
        ):
            raise RuntimeError("Cloud binding mismatch")
        if state.get("approved") is not True:
            return False
        receipt = self.call(
            f"decide/{event}/claim", {"approval_binding_digest": digest}
        )
        if (
            receipt.get("runtime_event_id") != event
            or receipt.get("claimed") is not True
            or receipt.get("approval_binding_verified") is not True
        ):
            raise RuntimeError("Unverified claim")
        return True

    def finish(self, event, digest, ok):
        self.call(
            f"decide/{event}/result",
            {
                "status": "executed" if ok else "failed",
                "approval_binding_digest": digest,
            },
        )
