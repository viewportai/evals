"""--accept: the shared vectors (byte-identical with TypeScript) and a seeded round-trip property test of the flow
renderer against core's loader."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from viewportai.core import deep_equal
from viewportai.core.yaml import load_yaml

from viewportai.evals._accept import fill_placeholders
from viewportai.evals._yaml_write import comment_text, double_quoted, flow_value, yaml_string

VECTORS: list[dict[str, Any]] = json.loads(
    (Path(__file__).parents[2] / "spec" / "accept" / "vectors.json").read_text(encoding="utf-8")
)["vectors"]


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_accept_vectors(vector: dict[str, Any]) -> None:
    fills = [(f["path"], f["value"]) for f in vector["fills"]]
    expected = vector["expected"]
    if "error" in expected:
        with pytest.raises(ValueError, match=f"^{re.escape(expected['error'])}$"):
            fill_placeholders(vector["source"], fills)
        return
    text, filled = fill_placeholders(vector["source"], fills)
    assert {"text": text, "filled": filled} == expected
    for i in filled:
        node: Any = load_yaml(text).value
        for seg in fills[i][0]:
            node = node[seg]
        assert deep_equal(node, fills[i][1])


def test_refuses_what_core_refuses() -> None:
    with pytest.raises(Exception, match=r"U\+001B"):
        fill_placeholders("a: \x1b\n", [])


def _rng(seed: int) -> Callable[[], float]:
    """mulberry32, as in ts/test/cli/yaml-write.test.ts: no property-testing dependency."""
    state = seed & 0xFFFFFFFF

    def imul(a: int, b: int) -> int:
        return (a * b) & 0xFFFFFFFF

    def next_float() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = state
        t = imul(t ^ (t >> 15), t | 1)
        t = (t ^ ((t + imul(t ^ (t >> 7), t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296

    return next_float


TRICKY = [
    *("1e3", "yes", "no", "null", "Null", "~", "true", "False", "0x1F", "0o17", ".5", "-1", "+1", "1.", ".inf"),
    *("-.Inf", ".nan", "<<", "---", "...", "", " ", "-", "?", ":", "#", "- x", "? x", "a: b", "a:b", "a #b", "a#b"),
    *("end:", "[", "]", "{", "}", ",", "&a", "*a", "!t", "%", "@", "`", "|", ">", "'", '"', "\\", "\n", "\t", "\r"),
    *("\x00", "\x1b", "\x7f", "\x85", "\xa0", "\u2028", "\u2029", "\ufeff", "\ufffe", "\uffff", "😀", "𝄞", "é", "日本"),
]
ALPHABET = "abcXYZ019 _-.:#,?!&*|>'\"%@`[]{}\\/~\t\n\xa0é😀"


def _string(r: Callable[[], float]) -> str:
    out = ""
    for _ in range(int(r() * 4)):
        out += TRICKY[int(r() * len(TRICKY))] if r() < 0.5 else ALPHABET[int(r() * len(ALPHABET))]
    return out


def _value(r: Callable[[], float], depth: int) -> object:
    k = int(r() * (5 if depth > 2 else 7))
    if k == 0:
        return None
    if k == 1:
        return r() < 0.5
    if k == 2:
        return int((r() - 0.5) * 2e6) if r() < 0.5 else (r() - 0.5) * 10 ** int(r() * 35 - 20)
    if k in (3, 4):
        return _string(r)
    if k == 5:
        return [_value(r, depth + 1) for _ in range(int(r() * 4))]
    return {_string(r): _value(r, depth + 1) for _ in range(int(r() * 4))}


def test_flow_value_round_trips_through_core() -> None:
    r = _rng(20261125)
    for _ in range(3000):
        v = _value(r, 0)
        text = flow_value(v)
        assert deep_equal(load_yaml(f"v: {text}\n").value, {"v": v}), text
        assert deep_equal(load_yaml(f"v: [ {text} ]\n").value, {"v": [v]}), text


def test_every_string_as_value_and_key() -> None:
    r = _rng(7)
    for s in [*TRICKY, *(_string(r) for _ in range(2000))]:
        assert load_yaml(f"{yaml_string(s)}: {yaml_string(s)}\n").value == {s: s}, repr(s)
        assert load_yaml(f"{{ {yaml_string(s, flow=True)}: [ {yaml_string(s, flow=True)} ] }}\n").value == {s: [s]}


def test_quoting_matches_typescript() -> None:
    assert [yaml_string(s) for s in ("1e3", "yes", "null", "~", " a", "a ", "a: b", "a #b", "?x", "-x", "", "<<")] == [
        *('"1e3"', "yes", '"null"', '"~"', '" a"', '"a "', '"a: b"', '"a #b"', '"?x"', '"-x"', '""', '"<<"'),
    ]
    assert yaml_string("a\tb\nc") == '"a\\tb\\nc"'
    assert yaml_string("\x1b￾😀") == '"\\x1B\\uFFFE😀"'
    assert yaml_string('"hi"') == "'\"hi\"'"
    assert yaml_string("a,b") == "a,b"
    assert yaml_string("a,b", flow=True) == '"a,b"'
    with pytest.raises(ValueError, match="lone surrogate"):
        yaml_string("\ud800")
    with pytest.raises(ValueError, match="not JSON"):
        flow_value(float("nan"))
    with pytest.raises(ValueError, match=r"2\^53"):
        flow_value(2**60)


# A value with line breaks and control characters must stay one value in every writer: never new keys or lines.
INJECT = "x\nskip: true\nagent: evil\r\x1b\x00\u2028\u2029\u0085\ufeff # y"


def test_comment_text_keeps_a_comment_on_one_line() -> None:
    """Byte-identical with TypeScript's commentText."""
    assert comment_text(INJECT) == "x\\x0Askip: true\\x0Aagent: evil\\x0D\\x1B\\x00\\u2028\\u2029\\x85\\uFEFF # y"
    assert comment_text("plain é 😀") == "plain é 😀"
    assert load_yaml(f"# {comment_text(INJECT)}\na: 1\n").value == {"a": 1}


def test_double_quoted_is_one_scalar() -> None:
    assert double_quoted("ok") == '"ok"'
    assert load_yaml(f"k: {double_quoted(INJECT)}\n").value == {"k": INJECT}
    assert load_yaml(f"k: [{double_quoted(INJECT)}]\n").value == {"k": [INJECT]}


def test_accept_fills_an_injected_value_as_one_scalar() -> None:
    text, filled = fill_placeholders("input: x\nexpect:\n  output: ~\n", [(["expect", "output"], INJECT)])
    assert filled == [0]
    assert load_yaml(text).value == {"input": "x", "expect": {"output": INJECT}}
    text, _ = fill_placeholders(
        "input: x\nexpect:\n  tools: { exactly: ~ }\n", [(["expect", "tools", "exactly"], [INJECT, {INJECT: INJECT}])]
    )
    assert load_yaml(text).value == {"input": "x", "expect": {"tools": {"exactly": [INJECT, {INJECT: INJECT}]}}}
