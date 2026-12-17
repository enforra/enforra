"""Local single-operator simulation. No connection to physical controllers."""

import argparse
import json
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from hashlib import sha256
from http.server import HTTPServer
from pathlib import Path
from secrets import token_hex, token_urlsafe
from time import monotonic

from enforra import EnforraClient
from enforra.policy import evaluate_policy

from cloud_link import Cloud
from dashboard import DashboardApplication, handler_for
from intent import Intent
from physics import Physics
from planner import Planner

POLICY = Path(__file__).with_name("edge-policy.yaml")
ORDERS = {"WO-167": "loading_zone", "WO-168": "maintenance_bay"}
AGENT = "warehouse-agent"
TOOL = "robot.navigate"


@dataclass(frozen=True)
class Mission:
    job: str
    order: str
    destination: str
    score: float
    revision: int
    expires: float

    def args(self):
        return dict(
            job=self.job,
            order=self.order,
            destination=self.destination,
            robot="SIM-07",
            revision=self.revision,
            simulation=True,
        )


class Edge(DashboardApplication):
    edge_view = True

    def __init__(self, backend, model, directory, code, cloud=None, clock=monotonic):
        self.operator_code = code
        self.backend, self.model, self.cloud, self.clock = backend, model, cloud, clock
        directory.mkdir(exist_ok=True, parents=True)
        self.digest = sha256(POLICY.read_bytes()).hexdigest()
        self.sdk = EnforraClient(
            policy_path=POLICY, audit_path=directory / "sdk.jsonl", agent=AGENT
        )
        self.journal = directory / "missions.jsonl"
        self.open, self.observe, self.revision = True, True, 1
        self.pending = self.running = None
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.log = []
        self.previous = "0" * 64
        self.dispatched = 0
        self.fault = False
        self.check()

    def check(self):
        p = self.sdk.policy_file
        if (
            sha256(POLICY.read_bytes()).hexdigest() != self.digest
            or p.mode != "enforce"
            or p.observe_only
            or (p.defaults or {}).get("decision") != "block"
        ):
            raise RuntimeError("Policy changed or invalid")

    def record(self, m, status, rule, remote=None):
        item = dict(
            **m.args(),
            score=m.score,
            status=status,
            rule=rule,
            event=remote,
            policy=self.digest,
            previous=self.previous,
            sequence=len(self.log) + 1,
        )
        item["hash"] = sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
        try:
            with self.journal.open("a") as f:
                f.write(json.dumps(item) + "\n")
                f.flush()
                os.fsync(f.fileno())
        except OSError:
            self.fault = True
            raise
        self.previous = item["hash"]
        self.log.append(item)
        return item

    def tick(self):
        if self.running and self.running[0].done():
            future, m, remote = self.running
            self.running = None
            try:
                ok = future.result()["phase"] == "arrived"
            except Exception:
                ok = False
            self.fault = not ok
            self.record(m, "arrived" if ok else "fault", "MuJoCo", remote[0])
            if remote[1]:
                try:
                    self.cloud.finish(*remote, ok)
                except RuntimeError:
                    self.record(m, "sync_failed", "result not confirmed", remote[0])
        if self.pending and self.clock() >= self.pending[0].expires:
            m, remote = self.pending
            self.pending = None
            self.record(m, "expired", "approval expired", remote[0])

    def state(self):
        self.tick()
        pending = None
        if self.pending:
            m, remote = self.pending
            pending = dict(
                **m.args(),
                seconds=max(0, int(m.expires - self.clock())),
                cloud=bool(remote[1]),
            )
        return dict(
            robot=self.backend.status(),
            observe=self.observe,
            open=self.open,
            revision=self.revision,
            events=self.log[-15:],
            pending=pending,
            running=bool(self.running),
            fault=self.fault,
            count=self.dispatched,
            cloud=bool(self.cloud),
            policy=self.digest[:12],
        )

    def request(self, payload):
        self.tick()
        self.check()
        if self.running or self.fault or type(payload) is not dict:
            raise ValueError("Busy or unavailable")
        if set(payload) == {"setting", "value", "revision"}:
            name, value = payload["setting"], payload["value"]
            if (
                name not in ("observe", "open")
                or type(value) is not bool
                or payload["revision"] != self.revision
            ):
                raise ValueError("Invalid configuration")
            if self.pending:
                self.record(self.pending[0], "revoked", "operator changed policy")
                self.pending = None
            setattr(self, name, value)
            self.revision += 1
            return {"revision": self.revision}
        if (
            self.pending
            or set(payload) != {"instruction", "order"}
            or payload["order"] not in ORDERS
        ):
            raise ValueError("Choose a work order")
        target, score = self.model.propose(payload["instruction"])
        m = Mission(
            token_hex(12),
            payload["order"],
            target,
            score,
            self.revision,
            self.clock() + 120,
        )
        return self.evaluate(m)

    def resolve(self, payload):
        self.tick()
        if (
            type(payload) is not dict
            or set(payload) != {"request_id", "approved"}
            or type(payload["approved"]) is not bool
            or not self.pending
            or self.pending[0].job != payload["request_id"]
            or self.fault
        ):
            raise ValueError("Invalid approval")
        m, remote = self.pending
        self.pending = None
        if not payload["approved"]:
            return self.record(m, "denied", "operator declined", remote[0])
        self.record(m, "reviewed", "operator confirmed", remote[0])
        return self.evaluate(m, True, remote)

    def evaluate(self, m, approved=False, remote=(None, None)):
        self.check()
        context = dict(
            order_matches=ORDERS[m.order] == m.destination,
            open=self.open,
            approved=approved,
        )
        args = m.args()
        result = evaluate_policy(
            self.sdk.policy_file,
            agent=AGENT,
            tool_name=TOOL,
            args=args,
            context=context,
        )
        rule = result.matched_policy_id or "default deny"
        if self.observe:
            return self.record(m, "preview_" + result.decision, rule)
        if result.decision == "block":
            self.sdk.run_tool(
                tool_name=TOOL,
                args=args,
                context=context,
                handler=lambda: (_ for _ in ()).throw(
                    RuntimeError("unexpected dispatch")
                ),
            )
            return self.record(m, "blocked", rule)
        if result.decision not in ("allow", "require_approval"):
            return self.record(m, "blocked", "unsupported policy")
        try:
            if self.cloud and not remote[0]:
                remote = self.cloud.decide(args)
            if remote[1] and approved and not self.cloud.claim(*remote):
                self.pending = (m, remote)
                return self.record(
                    m, "waiting", "cloud approval outstanding", remote[0]
                )
        except RuntimeError:
            return self.record(
                m, "blocked", "cloud authorization unavailable or denied", remote[0]
            )
        if self.clock() >= m.expires or m.revision != self.revision or self.running:
            return self.record(m, "blocked", "stale job", remote[0])
        if remote[1] and not approved:
            self.pending = (m, remote)
            return self.record(m, "waiting", "cloud approval required", remote[0])

        def enqueue():
            self.check()
            if (
                self.clock() >= m.expires
                or self.fault
                or not self.open
                or self.observe
                or not context["order_matches"]
                or m.destination != ORDERS[m.order]
            ):
                raise RuntimeError("Context invalid")
            self.record(m, "authorized", rule, remote[0])
            self.running = (
                self.pool.submit(self.backend.navigate, m.destination),
                m,
                remote,
            )
            self.dispatched += 1
            return {"accepted": True}

        reply = self.sdk.run_tool(
            tool_name=TOOL, args=args, context=context, handler=enqueue
        )
        if reply.status == "pending_approval":
            self.pending = (m, remote)
            return self.record(m, "waiting", rule, remote[0])
        return self.record(
            m,
            "dispatched" if reply.ok and reply.executed else "failed",
            rule,
            remote[0],
        )


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--model", type=Path, default=Path(".enforra/model"))
    cli.add_argument(
        "--cloud",
        action="store_true",
        help="Require HTTPS project authorization (staging simulation)",
    )
    cli.add_argument("--port", type=int, default=8776)
    cli.add_argument(
        "--check", action="store_true", help="Run headless acceptance with no cloud"
    )
    opts = cli.parse_args()
    if not __debug__ and opts.check:
        cli.error("Acceptance assertions require standard Python mode")
    if opts.cloud and opts.check:
        cli.error("Run offline checks separately")
    model = Intent(opts.model)
    cloud = None
    if opts.cloud:
        cloud = Cloud(os.environ["ENFORRA_API_URL"], os.environ.pop("ENFORRA_API_KEY"))
        cloud.register()
    planner = Planner()
    lab = Path(".enforra/runs") / token_hex(8)
    try:
        app = Edge(
            Physics(planner, not opts.check), model, lab, token_urlsafe(24), cloud
        )
        try:
            if opts.check:
                from acceptance import exercise

                exercise(app, lab)
            else:
                with HTTPServer(("127.0.0.1", opts.port), handler_for(app)) as server:
                    server.timeout = 0.1
                    print(
                        f"Live warehouse: http://127.0.0.1:{server.server_port}/live",
                        flush=True,
                    )
                    print(f"Operator code: {app.operator_code}", flush=True)
                    while True:
                        server.handle_request()
                        app.tick()
        finally:
            app.pool.shutdown(wait=True)
            app.tick()
    finally:
        planner.close()


if __name__ == "__main__":
    main()
