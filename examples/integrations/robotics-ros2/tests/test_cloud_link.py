import pytest

from cloud_link import Cloud


@pytest.mark.parametrize(
    "origin",
    ["http://localhost", "https://user@example.com", "https://example.com/path"],
)
def test_requires_https_origin(origin):
    with pytest.raises(ValueError):
        Cloud(origin, "test")


def test_registration_decision_and_result():
    link = Cloud("https://example.invalid", "test")
    calls = []

    def reply(path, body=None):
        calls.append((path, body))
        return dict(
            decision="allow",
            should_execute=True,
            runtime_event_id="abc",
            enforcement_mode="enforce",
        )

    link.call = reply
    link.register()
    assert link.decide({"job": "test"}) == ("abc", None)
    link.finish("abc", "a" * 64, True)
    assert [path for path, _ in calls] == [
        "agent-capabilities/register",
        "decide",
        "decide/abc/result",
    ]


@pytest.mark.parametrize(
    "patch",
    [
        dict(decision="block"),
        dict(should_execute=1),
        dict(enforcement_mode="observe"),
        dict(runtime_event_id="../abc"),
    ],
)
def test_invalid_decision(patch):
    link = Cloud("https://example.invalid", "test")
    link.call = lambda *_: (
        dict(
            decision="allow",
            should_execute=True,
            runtime_event_id="abc",
            enforcement_mode="enforce",
        )
        | patch
    )
    with pytest.raises(RuntimeError):
        link.decide({})


def test_claim_requires_matching_binding_and_receipt():
    link = Cloud("https://example.invalid", "test")
    response = dict(
        runtime_event_id="id",
        decision="require_approval",
        should_execute=False,
        enforcement_mode="enforce",
        approval_binding_digest="a" * 64,
    )
    link.call = lambda *_: response
    args = link.decide({})
    assert not link.claim(*args)
    with pytest.raises(RuntimeError):
        link.claim("id", "b" * 64)
    response.update(approved=True)
    with pytest.raises(RuntimeError):
        link.claim(*args)
    response.update(claimed=True, approval_binding_verified=True)
    assert link.claim(*args)
