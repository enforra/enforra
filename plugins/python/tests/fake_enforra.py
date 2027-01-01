"""A small stand-in for the Enforra API. Like the real one it accepts a claim once, and a result only after a claim."""

from __future__ import annotations

import hashlib
import json
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

API_KEY = "enf_cloud_test_0123456789abcdef"
BLOCK = {"decision": "block", "reason": "Matched policy: Not this one"}
ALLOW = {"decision": "allow", "reason": "Matched policy: Fine"}

# What the real API answers, as it is, when the actions of the month are used up.
_USED_UP = {"runtime_event_id": "", "quota_warning": True}
USED_UP_WATCHING = {
    "raw": json.dumps(
        {
            **_USED_UP,
            "decision": "allow",
            "should_execute": True,
            "reason": "The actions of this month are used up, so Enforra did not check or record this one. "
            "The project only watches, so nothing is stopped.",
            "enforcement_mode": "observe",
        }
    ).encode()
}
USED_UP_PROTECTED = {
    "raw": json.dumps(
        {
            **_USED_UP,
            "decision": "block",
            "should_execute": False,
            "reason": "Monthly governed action quota exceeded (10000/10000). "
            "Purchase additional actions or upgrade your plan to continue.",
        }
    ).encode()
}


def approval(*polls: str, **more: object) -> dict:
    """A rule that wants a person. `polls` are the answers to the status requests, the last one stays."""
    return {"decision": "require_approval", "reason": "Matched policy: Ask first", "polls": list(polls), **more}


class FakeEnforra:
    """`rules` says what to answer for each tool. A tool without a rule is allowed.

    A rule may also have: "effective_args" (dict, or a function that makes it from the request), "http" (a status to fail
    with), "raw" (a body as it is), "delay" (seconds), "enforcement_mode", "status_digest", "claim_http", "claim_body",
    "result_http", "second_look" (wants one where it is offered; this is the answer when that says 9 or more, or fails).
    """

    def __init__(self) -> None:
        self.rules: dict[str, dict] = {}
        self.requests: list[tuple[str, str, dict]] = []
        self.headers: list[dict[str, str]] = []
        self.register_delay = 0.0
        self.register_http = 200
        self._events: dict[str, dict] = {}
        self._lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                fake._handle(self, {})

            def do_POST(self) -> None:
                fake._handle(self, json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

            def log_message(self, *args: object) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        threading.Thread(target=self._server.serve_forever, args=(0.01,), daemon=True).start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def steps(self) -> list[str]:
        """What was asked, in order, such as ["decide", "status", "claim", "result"]. Without the registration."""
        return [path.rsplit("/", 1)[-1] for _, path, _ in self.requests if not path.endswith("/register")]

    def bodies(self, step: str) -> list[dict]:
        return [body for _, path, body in self.requests if path.endswith("/" + step)]

    def registered(self) -> dict[str, dict]:
        return {tool["name"]: tool for body in self.bodies("register") for tool in body["tools"]}

    def _handle(self, http: BaseHTTPRequestHandler, body: dict) -> None:
        with self._lock:
            self.requests.append((http.command, http.path, body))
            self.headers.append({name.lower(): value for name, value in http.headers.items()})
        try:
            status, answer = self._answer(http.path, body)
            data = answer if isinstance(answer, bytes) else json.dumps(answer).encode()
            http.send_response(status)
            if 300 <= status < 400:
                http.send_header("Location", answer["location"])
            http.send_header("Content-Length", str(len(data)))
            http.end_headers()
            http.wfile.write(data)
        except OSError:
            pass  # the client did not wait for the answer

    def _answer(self, path: str, body: dict) -> tuple[int, dict | bytes]:
        if path == "/v1/agent-capabilities/register":
            time.sleep(self.register_delay)
            return self.register_http, {"created": len(body["tools"]), "detail": "No room for more agents"}
        if path == "/v1/decide":
            return self._decide(body)
        event_id, step = path.removeprefix("/v1/decide/").split("/")
        with self._lock:
            return getattr(self, "_" + step)(event_id, self._events[event_id], body)

    def _decide(self, body: dict) -> tuple[int, dict | bytes]:
        rule = self.rules.get(body["tool_name"], ALLOW)
        look = body.get("context", {}).get("request_facts", {}).get("second_look")
        if "second_look" in rule and look == "ready":
            reason = "Enforra wants the second look first."
            return 201, {"decision": "block", "should_execute": False, "reason": reason, "runtime_event_id": "", "second_look": "wanted"}
        if "second_look" in rule and (look == "failed" or (look or 0) >= 9):
            rule = rule["second_look"]
        time.sleep(rule.get("delay", 0))
        if "raw" in rule:
            return 200, rule["raw"]
        if "http" in rule:
            return rule["http"], {"detail": rule.get("detail", "Something went wrong"), "location": rule.get("location")}
        event_id, decision = str(uuid.uuid4()), rule["decision"]
        effective = rule.get("effective_args")
        if callable(effective):
            effective = effective(body)
        answer = {
            "decision": decision,
            "should_execute": decision in ("allow", "log_only"),
            "reason": rule["reason"],
            "enforcement_mode": rule.get("enforcement_mode", "enforce"),
            "runtime_event_id": event_id,
        }
        if effective is not None:
            answer["effective_args"] = effective
        if decision == "require_approval":
            digest = hashlib.sha256(json.dumps([event_id, body["args_summary"]]).encode()).hexdigest()
            answer |= {"approval_binding_digest": digest, "effective_args": effective or body["args_summary"]}
            with self._lock:
                self._events[event_id] = {"rule": rule, "digest": digest, "polls": list(rule["polls"]), "state": "pending"}
        return 201, answer

    def _status(self, event_id: str, event: dict, _: dict) -> tuple[int, dict]:
        polls = event["polls"]
        state = polls.pop(0) if len(polls) > 1 else polls[0]
        if state == "error":
            return 503, {"detail": "Not now"}
        event["state"] = state
        return 200, {
            "runtime_event_id": event_id,
            "decision": "require_approval",
            # The real API reports an expired request as rejected, and says so in approval_status.
            "status": {"pending": "pending_approval", "expired": "rejected"}.get(state, state),
            "approval_status": state,
            "approved": state == "approved",
            "approval_binding_digest": event["rule"].get("status_digest", event["digest"]),
        }

    def _claim(self, event_id: str, event: dict, body: dict) -> tuple[int, dict]:
        rule = event["rule"]
        if "claim_http" in rule:
            return rule["claim_http"], {"detail": "Approval has already been claimed for execution."}
        if "claim_body" in rule:
            return 200, rule["claim_body"]
        if event["state"] != "approved" or body["approval_binding_digest"] != event["digest"] or event.get("claimed"):
            return 409, {"detail": "Approval has already been claimed for execution."}
        event["claimed"] = True
        return 200, {"runtime_event_id": event_id, "claimed": True, "approval_binding_verified": True}

    def _result(self, event_id: str, event: dict, body: dict) -> tuple[int, dict]:
        if "result_http" in event["rule"]:
            return event["rule"]["result_http"], {"detail": "Not now"}
        if not event.get("claimed") or body["approval_binding_digest"] != event["digest"]:
            return 409, {"detail": "Execution was not claimed before result reporting."}
        return 200, {"runtime_event_id": event_id, "status": body["status"], "approval_binding_verified": True}
