from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import HTTPServer
import json

import pytest

from approval import ApprovalCoordinator
from dashboard import DashboardApplication, handler_for
from gateway import RobotGateway
from simulator import WarehouseSimulator

# This is a non-secret test-only value; production creates an ephemeral random code.
TEST_CODE = "local-test-fixture"


@pytest.fixture
def server(tmp_path):
    robot = WarehouseSimulator()
    audit = tmp_path / "audit.jsonl"
    app = DashboardApplication(ApprovalCoordinator(RobotGateway(robot, audit)), audit, TEST_CODE)
    with HTTPServer(("127.0.0.1", 0), handler_for(app)) as httpd:
        with ThreadPoolExecutor(max_workers=1) as executor:
            executor.submit(httpd.serve_forever)
            try:
                yield httpd.server_port, robot, audit
            finally:
                httpd.shutdown()


def call(server, method, route, payload=None, authenticated=True, headers=None):
    port = server[0]
    combined = {"Content-Type": "application/json"}
    if authenticated:
        combined["Authorization"] = f"Bearer {TEST_CODE}"
    combined.update(headers or {})
    if payload is not None and type(payload) is not bytes:
        payload = json.dumps(payload)
    with_connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        with_connection.request(method, route, body=payload, headers=combined)
        response = with_connection.getresponse()
        body = response.read()
        if response.getheader("Content-Type") == "application/json":
            body = json.loads(body)
        return response.status, body
    finally:
        with_connection.close()


def test_operator_authentication_required_for_audit_and_actions(server):
    assert call(server, "GET", "/api/state", authenticated=False)[0] == 401
    assert call(server, "POST", "/api/request", {"action": "status"}, False)[0] == 401
    assert call(server, "POST", "/api/resolve", {"request_id": "known", "approved": True}, False)[0] == 401
    assert server[1].moves == []


def test_full_isolated_agent_and_authenticated_approval_flow(server):
    outcome = call(server, "POST", "/api/request", {"action": "navigate", "destination": "loading_zone"})
    assert outcome == (200, {"status": "executed", "decision": "allow", "executed": True})
    outcome = call(server, "POST", "/api/request", {"action": "navigate", "destination": "maintenance_bay"})
    request_id = outcome[1]["request_id"]
    assert outcome[0] == 200 and outcome[1]["status"] == "pending_approval"
    assert server[1].moves == ["loading_zone"]
    assert call(server, "POST", "/api/resolve", {"request_id": request_id, "approved": True}, False)[0] == 401
    assert call(server, "POST", "/api/resolve", {"request_id": request_id, "approved": True})[1]["status"] == "executed"
    assert call(server, "POST", "/api/resolve", {"request_id": request_id, "approved": True})[1]["status"] == "not_pending"
    assert server[1].moves == ["loading_zone", "maintenance_bay"]
    status, state = call(server, "GET", "/api/state")
    assert status == 200 and state["pending"] == [] and state["events"]
    assert TEST_CODE not in server[2].read_text()


@pytest.mark.parametrize("headers", [{"Origin": "https://example.invalid"}, {"Host": "example.invalid"}, {"Authorization": "Bearer incorrect"}])
def test_untrusted_origin_host_or_credential_rejected(server, headers):
    status, _ = call(server, "POST", "/api/request", {"action": "status"}, headers=headers)
    assert status in {401, 403}


@pytest.mark.parametrize("body", [b'{"approved":false,"approved":true}', b"not json", b"x" * 4097, b""])
def test_malformed_body_does_not_resolve(server, body):
    assert call(server, "POST", "/api/resolve", body)[0] == 400
    assert server[1].moves == []


def test_static_console_served_but_private_routes_unavailable(server):
    assert call(server, "GET", "/", authenticated=False)[0] == 200
    assert call(server, "GET", "/dashboard.css", authenticated=False)[0] == 200
    assert call(server, "GET", "/dashboard.js", authenticated=False)[0] == 200
    assert call(server, "GET", "/approval.py", authenticated=False)[0] == 404
    assert call(server, "POST", "/unexpected", {})[0] == 404


def test_warehouse_asset_allowlist(server):
    for path in ["/warehouse", "/warehouse.css", "/warehouse.js", "/missions.js"]:
        status, body = call(server, "GET", path, authenticated=False)
        assert status == 200 and body
        assert TEST_CODE.encode() not in body
    assert call(server, "GET", "/.enforra/visual/package.json")[0] == 404
    assert call(server, "GET", "/warehouse/../policy.yaml")[0] == 404


def test_optional_renderer(server, tmp_path, monkeypatch):
    monkeypatch.setattr("dashboard.BASE", tmp_path)
    assert call(server, "GET", "/three.module.min.js")[0] == 404
    module = tmp_path / ".enforra/visual/node_modules/three/build/three.module.min.js"
    module.parent.mkdir(parents=True)
    module.write_bytes(b"/* test renderer */")
    assert call(server, "GET", "/three.module.min.js") == (200, module.read_bytes())
