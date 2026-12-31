"""Reads a policy file as the Node package does, so that one file means the same in both.

PyYAML follows YAML 1.1. There, the country NO is false, 12:30 is the number 750, and a field that stands in a rule twice is no
error: the last one counts. The Node package follows YAML 1.2."""

from __future__ import annotations

import re
from typing import Any

import yaml


class _PolicyLoader(yaml.SafeLoader):
    yaml_implicit_resolvers: dict[str, list[tuple[str, re.Pattern[str]]]] = {}

    def construct_mapping(self, node: yaml.MappingNode, deep: bool = False) -> dict[Any, Any]:
        seen = set()
        for key_node, _ in node.value:
            if not isinstance(key_node, yaml.ScalarNode) or key_node.value == "<<":
                continue
            if key_node.value in seen:
                line = key_node.start_mark.line + 1
                raise ValueError(f'policy file, line {line}: the field "{key_node.value}" stands there twice')
            seen.add(key_node.value)
        return super().construct_mapping(node, deep)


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


def read_yaml(source: str) -> Any:
    return yaml.load(source, Loader=_PolicyLoader)  # a SafeLoader: it makes no objects of other classes
