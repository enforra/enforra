"""Reads a policy file as the Node package does, so that one file means the same in both.

PyYAML follows YAML 1.1. There, 12:30 is the number 750, and a field that stands in a rule twice is no error: the last one
counts. The Node package follows YAML 1.2. Words such as yes and NO, which mean something else in each, are refused by both."""

from __future__ import annotations

import re
from typing import Any

import yaml


# Without quotes, YAML 1.1 reads them as true, false or another number, and YAML 1.2 as a text or as they stand there.
_READ_IN_TWO_WAYS = re.compile(
    r"(?:yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF|[-+]?0[0-9_]*[0-9]|[-+]?[0-9]+_[0-9_]*(?:\.[0-9_]*)?|0b[01_]+)"
)


class _PolicyLoader(yaml.SafeLoader):
    yaml_implicit_resolvers: dict[str | None, list[tuple[str, re.Pattern[str]]]] = {}
    what = "policy file"  # what the error messages call it

    def compose_scalar_node(self, anchor: Any) -> yaml.ScalarNode:
        """A rule with `value: yes` was about True in earlier versions, and never matches it in YAML 1.2. So nobody guesses."""
        node = super().compose_scalar_node(anchor)
        if node.style is None and _READ_IN_TWO_WAYS.fullmatch(node.value):
            line = node.start_mark.line + 1
            raise ValueError(f"{self.what}, line {line}: {_how_to_write(node.value)}")
        return node

    def construct_mapping(self, node: yaml.MappingNode, deep: bool = False) -> dict[Any, Any]:
        seen = set()
        for key_node, _ in node.value:
            if not isinstance(key_node, yaml.ScalarNode) or key_node.value == "<<":
                continue
            if key_node.value in seen:
                line = key_node.start_mark.line + 1
                raise ValueError(f'{self.what}, line {line}: the field "{key_node.value}" stands there twice')
            seen.add(key_node.value)
        return super().construct_mapping(node, deep)


def _how_to_write(text: str) -> str:
    other = {"yes": "true", "on": "true", "no": "false", "off": "false"}.get(text.lower(), "the number in the usual way")
    return f'write {other}, or put "{text}" in quotes. Without quotes, programs read it in two ways'


def _construct_bool(loader: _PolicyLoader, node: yaml.ScalarNode) -> bool:
    return loader.construct_scalar(node).lower() == "true"


def _construct_int(loader: _PolicyLoader, node: yaml.ScalarNode) -> int:
    text = loader.construct_scalar(node)
    return int(text, 0) if text[:2] in ("0o", "0x") else int(text)


def _construct_float(loader: _PolicyLoader, node: yaml.ScalarNode) -> float:
    return float(loader.construct_scalar(node).lower().replace(".inf", "inf").replace(".nan", "nan"))


_TAG = "tag:yaml.org,2002:"
_SIGNS_AND_DIGITS = list("-+0123456789")
# The core schema of YAML 1.2. Whatever fits nothing here is a text.
for _name, _pattern, _first in (
    ("null", r"^(?:~|null|Null|NULL|)$", ["~", "n", "N", ""]),
    ("bool", r"^(?:true|True|TRUE|false|False|FALSE)$", list("tTfF")),
    ("int", r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$", _SIGNS_AND_DIGITS),
    (
        "float",
        r"^(?:[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$",
        [*_SIGNS_AND_DIGITS, "."],
    ),
    ("merge", r"^<<$", ["<"]),
):
    _PolicyLoader.add_implicit_resolver(_TAG + _name, re.compile(_pattern), _first)
_PolicyLoader.add_constructor(_TAG + "bool", _construct_bool)
_PolicyLoader.add_constructor(_TAG + "int", _construct_int)
_PolicyLoader.add_constructor(_TAG + "float", _construct_float)


def read_yaml(source: str, what: str = "policy file") -> Any:
    """`what` is the name of the file in the error messages."""
    loader_class = type("_Loader", (_PolicyLoader,), {"what": what})
    try:
        return yaml.load(source, Loader=loader_class)  # a SafeLoader: it makes no objects of other classes
    except yaml.YAMLError as error:
        mark = getattr(error, "problem_mark", None)
        place = "" if mark is None else f", line {mark.line + 1}"
        raise ValueError(f"{what}{place}: {getattr(error, 'problem', None) or error}") from None
