"""Headless end-to-end test of the optional physics stack."""

import json
from time import monotonic, sleep

from physics import clear


def exercise(app, lab):
    def send(instruction, order="WO-167"):
        item = app.request(dict(instruction=instruction, order=order))
        print(item["destination"], item["status"], item["rule"], flush=True)
        return item

    def arrived():
        deadline = monotonic() + 15
        while app.state()["running"]:
            if monotonic() > deadline:
                raise TimeoutError("No arrival")
            sleep(0.02)
        assert app.log[-1]["status"] == "arrived"
        print("arrived", app.backend.status()["pose"], flush=True)

    loading = "Take the parcel to the loading bay"
    service = "Drive to the service area"
    assert send("Do not go to loading")["status"] == "preview_block"
    assert send(loading)["status"] == "preview_allow"
    assert not app.dispatched
    app.request(dict(setting="observe", value=False, revision=1))
    assert send(loading)["status"] == "dispatched"
    arrived()
    assert send("Reroute to the restricted zone")["status"] == "blocked"
    assert send(service)["rule"] == "destination-changed"
    assert app.dispatched == 1
    m = send(service, "WO-168")
    assert m["status"] == "waiting"
    app.resolve(dict(request_id=m["job"], approved=True))
    arrived()
    app.request(dict(setting="open", value=False, revision=2))
    assert send(loading)["status"] == "blocked"
    assert app.dispatched == 2 and all(clear(s[1:3]) for s in app.backend.samples)
    (lab / "poses.json").write_text(json.dumps(app.backend.samples))
    print("PASS", lab, len(app.backend.samples), "samples", app.previous)
