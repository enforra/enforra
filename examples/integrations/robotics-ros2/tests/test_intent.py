import pytest

from intent import Intent


@pytest.mark.parametrize(
    "text",
    [
        "Do not deliver to loading",
        "Never enter the dock",
        "Stop",
        "Loading or repair?",
        "don’t go to maintenance",
    ],
)
def test_negation_or_ambiguity_is_not_a_job(text):
    assert Intent.__new__(Intent).propose(text) == ("unknown", 0.0)


@pytest.mark.parametrize("text", [True, "", " ", "X" * 181])
def test_malformed_instructions(text):
    with pytest.raises(ValueError):
        Intent.__new__(Intent).propose(text)
