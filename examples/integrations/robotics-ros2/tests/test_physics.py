import pytest

from physics import clear, validate


def test_valid_short_path():
    validate([(-5.0, 1.9), (-5.0, 2.0)], (-5.0, 1.8), (-5.0, 2.0))


@pytest.mark.parametrize(
    "path", [[], [(0.0, 1.0)], [(float("nan"), 1.0)], [(-5.0, 2.0)], [(-5.0, -2.9)]]
)
def test_invalid_route(path):
    with pytest.raises(ValueError):
        validate(path, (-5.0, -3.0), (-5.0, 2.0))


def test_body_margin():
    assert not clear((2.5, 1))
    assert clear((3, 1))
