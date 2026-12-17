import pytest

from edge import Edge
from onboarding import verify


class Model:
    def propose(self, text):
        return text, 0.9


class Plant:
    def __init__(self):
        self.calls = []

    def status(self):
        return {}

    def navigate(self, name):
        self.calls.append(name)
        return {"phase": "arrived"}


@pytest.fixture
def app(tmp_path):
    obj = Edge(Plant(), Model(), tmp_path, "test", clock=lambda: 0)
    yield obj
    obj.pool.shutdown()
    obj.tick()


def enable(app):
    app.request(dict(setting="observe", value=False, revision=1))


def pending(app):
    return app.request(dict(instruction="maintenance_bay", order="WO-168"))["job"]


def test_preview_is_non_executing_and_journal_detects_changes(app, tmp_path):
    assert (
        app.request(dict(instruction="loading_zone", order="WO-167"))["status"]
        == "preview_allow"
    )
    assert not app.backend.calls
    enable(app)
    assert (
        app.request(dict(instruction="loading_zone", order="WO-167"))["status"]
        == "dispatched"
    )
    app.running[0].result(2)
    assert app.state()["events"][-1]["status"] == "arrived"
    path = tmp_path / "missions.jsonl"
    assert verify(path, app.previous)["records"] == 4
    with pytest.raises(ValueError):
        verify(path, "0" * 64)
    path.write_text(path.read_text().replace("loading_zone", "maintenance_bay"))
    with pytest.raises(ValueError):
        verify(path, app.previous)


@pytest.mark.parametrize("target", ["unknown", "maintenance_bay", "restricted_zone"])
def test_changed_destination_never_dispatches(app, target):
    enable(app)
    assert app.request(dict(instruction=target, order="WO-167"))["status"] == "blocked"
    assert not app.backend.calls and not app.pending


@pytest.mark.parametrize("reason", ["deny", "change", "expire", "approve"])
def test_approval_consumption(app, reason):
    enable(app)
    key = pending(app)
    with pytest.raises(ValueError):
        app.resolve(dict(request_id="bad", approved=True))
    if reason == "change":
        app.request(dict(setting="open", value=False, revision=2))
        assert (
            app.request(dict(instruction="loading_zone", order="WO-167"))["rule"]
            == "dispatch-paused"
        )
    elif reason == "expire":
        app.clock = lambda: 123
    else:
        app.resolve(dict(request_id=key, approved=reason == "approve"))
    with pytest.raises(ValueError):
        app.resolve(dict(request_id=key, approved=True))
    assert app.dispatched == int(reason == "approve")


def test_no_forged_context_and_stale_revision(app):
    enable(app)
    with pytest.raises(ValueError):
        app.request(dict(instruction="loading_zone", order="WO-167", approved=True))
    with pytest.raises(ValueError):
        app.request(dict(setting="open", value=False, revision=1))
    with pytest.raises(ValueError):
        app.request(dict(instruction="loading_zone", order="made-up"))


def test_cloud_failure_cannot_fall_back(app):
    class Down:
        def decide(self, args):
            raise RuntimeError

    app.cloud = Down()
    enable(app)
    assert (
        app.request(dict(instruction="loading_zone", order="WO-167"))["status"]
        == "blocked"
    )
    assert not app.backend.calls


def test_cloud_approval_rechecks_and_records_result(app):
    finished = []

    class Link:
        approved = False

        def decide(self, args):
            assert "instruction" not in args
            return "id", "binding"

        def claim(self, *args):
            return self.approved

        def finish(self, *args):
            finished.append(args)

    app.cloud = Link()
    enable(app)
    job = pending(app)
    assert app.resolve(dict(request_id=job, approved=True))["status"] == "waiting"
    assert not app.backend.calls
    app.cloud.approved = True
    assert app.resolve(dict(request_id=job, approved=True))["status"] == "dispatched"
    app.running[0].result(2)
    app.tick()
    assert finished == [("id", "binding", True)]
