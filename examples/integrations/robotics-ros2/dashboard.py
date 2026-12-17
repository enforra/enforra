"""Loopback-only experimental operator console. No cloud integration or hardware."""

import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer
import hmac
import json
from pathlib import Path
from secrets import token_urlsafe
from urllib.parse import urlsplit

from approval import ApprovalCoordinator
from gateway import RobotGateway
from isolation import decode_message, run_agent
from simulator import WarehouseSimulator

BASE = Path(__file__).resolve().parent
MAX_BODY = 4096


class DashboardApplication:
    def __init__(self, coordinator: ApprovalCoordinator, audit: Path, operator_code: str, backend_label: str = 'In-memory simulator'):
        self.coordinator = coordinator
        self.audit = audit
        self.operator_code = operator_code
        self.backend_label = backend_label

    def authorized(self, header: str | None) -> bool:
        return bool(header and hmac.compare_digest(
            header.encode(), ("Bearer " + self.operator_code).encode()
        ))

    def state(self) -> dict:
        events = []
        if self.audit.exists():
            # Bound response size; only project known public demo fields.
            with self.audit.open("rb") as handle:
                handle.seek(0, 2)
                size = handle.tell()
                handle.seek(max(0, size - 131072))
                chunk = handle.read(131072)
            lines = chunk.splitlines()
            if size > 131072:
                lines = lines[1:]
            for line in lines[-100:]:
                event = json.loads(line)
                args = event.get("args_redacted") or {}
                events.append({
                    "tool": event["tool_name"],
                    "decision": event["decision"],
                    "status": event["status"],
                    "destination": args.get("destination"),
                    "policy": event.get("matched_policy_id"),
                    "timestamp": event["timestamp"],
                })
        return {"pending": self.coordinator.pending(), "events": events, "backend": self.backend_label}

    def request(self, payload: object) -> dict:
        return self.public_result(self.coordinator.submit(run_agent(BASE / "agent_example.py", payload)))

    def resolve(self, payload: object) -> dict:
        if not isinstance(payload, dict) or set(payload) != {"request_id", "approved"}:
            raise ValueError("invalid resolution shape")
        return self.public_result(self.coordinator.resolve(payload["request_id"], payload["approved"]))

    @staticmethod
    def public_result(result: dict) -> dict:
        return {key: result[key] for key in ("status", "decision", "executed", "request_id") if key in result}


def handler_for(app: DashboardApplication):
    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(5)

        def log_message(self, *_):
            # Never log authorization headers, URLs containing data, or request bodies.
            pass

        def reply(self, code: int, content, content_type="application/json"):
            body = json.dumps(content).encode() if content_type == "application/json" else content
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            self.end_headers()
            self.wfile.write(body)

        def local_origin(self) -> bool:
            host = f"127.0.0.1:{self.server.server_port}"
            return self.headers.get("Host") == host and self.headers.get("Origin") in (None, f"http://{host}")

        def do_GET(self):
            if not self.local_origin():
                return self.reply(403, {"error": "local origin required"})
            path = urlsplit(self.path).path
            assets = {
                "/": ("dashboard.html", "text/html; charset=utf-8"),
                "/dashboard.css": ("dashboard.css", "text/css; charset=utf-8"),
                "/dashboard.js": ("dashboard.js", "text/javascript; charset=utf-8"),
            }
            if path == "/three.module.min.js":
                module = BASE / ".enforra/visual/node_modules/three/build/three.module.min.js"
                if module.is_file():
                    return self.reply(200, module.read_bytes(), "text/javascript; charset=utf-8")
                return self.reply(404, {"error": "install optional warehouse renderer"})
            assets.update({
                "/warehouse": ("warehouse.html", "text/html; charset=utf-8"),
                "/warehouse.css": ("warehouse.css", "text/css; charset=utf-8"),
                "/warehouse.js": ("warehouse.js", "text/javascript; charset=utf-8"),
                "/missions.js": ("missions.js", "text/javascript; charset=utf-8"),
            })
            if getattr(app, "edge_view", False):
                assets = {
                    "/live": ("live.html","text/html; charset=utf-8"),
                    "/live.js": ("live.js","text/javascript; charset=utf-8"),
                    "/live.css": ("live.css","text/css; charset=utf-8"),
                    "/warehouse.js": assets["/warehouse.js"],
                }
            if path in assets:
                filename, kind = assets[path]
                return self.reply(200, (BASE / filename).read_bytes(), kind)
            if path != "/api/state":
                return self.reply(404, {"error": "not found"})
            if not app.authorized(self.headers.get("Authorization")):
                return self.reply(401, {"error": "operator authentication required"})
            try:
                return self.reply(200, app.state())
            except (ValueError, OSError, KeyError):
                return self.reply(500, {"error": "audit state unavailable"})

        def do_POST(self):
            if not self.local_origin():
                return self.reply(403, {"error": "local origin required"})
            if not app.authorized(self.headers.get("Authorization")):
                return self.reply(401, {"error": "operator authentication required"})
            route = urlsplit(self.path).path
            if route not in {"/api/request", "/api/resolve"}:
                return self.reply(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BODY or self.headers.get_content_type() != "application/json":
                    return self.reply(400, {"error": "invalid body"})
                payload = decode_message(self.rfile.read(length))
                result = app.request(payload) if route == "/api/request" else app.resolve(payload)
                return self.reply(200, result)
            except (ValueError, TypeError):
                return self.reply(400, {"error": "invalid request"})
            except (RuntimeError, OSError, TimeoutError):
                return self.reply(503, {"error": "operation failed; verify simulator and audit before retrying"})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--audit", type=Path, default=Path(".enforra/robotics-console.jsonl"))
    types = parser.add_mutually_exclusive_group()
    types.add_argument("--gazebo", action="store_true")
    types.add_argument("--ros-transport", action="store_true", help="synthetic ROS action endpoint, not Gazebo")
    parser.add_argument("--loading", nargs=2, type=float)
    parser.add_argument("--maintenance", nargs=2, type=float)
    args = parser.parse_args()
    using_ros = args.gazebo or args.ros_transport
    if using_ros:
        if args.loading is None or args.maintenance is None:
            parser.error("ROS simulation requires both trusted simulation waypoints")
        from nav2_simulation import Nav2Simulation
        backend = Nav2Simulation(*args.loading, tuple(args.maintenance))
    else:
        backend = WarehouseSimulator()
    # Operator code is printed only to the trusted terminal; no credential file.
    code = token_urlsafe(24)
    label = "Gazebo / Nav2" if args.gazebo else "ROS 2 transport · synthetic controller" if args.ros_transport else "In-memory simulator"
    app = DashboardApplication(ApprovalCoordinator(RobotGateway(backend, args.audit)), args.audit, code, label)
    try:
        with HTTPServer(("127.0.0.1", args.port), handler_for(app)) as server:
            print(f"Console: http://127.0.0.1:{server.server_port}", flush=True)
            print(f"Operator code: {code}", flush=True)
            print(f"3D simulation: http://127.0.0.1:{server.server_port}/warehouse", flush=True)
            server.serve_forever()
    finally:
        if using_ros:
            backend.close()


if __name__ == "__main__":
    main()
