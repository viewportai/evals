"""Request normalization shared by every interceptor.

Which hosts are intercepted, how a request becomes a match key, and what is masked before anything is stored.
The TypeScript twin is ``ts/src/replay/normalize.ts``; keep them in step.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from urllib.parse import unquote_plus

import httpx

if TYPE_CHECKING:
    from .key import JsonValue

DEFAULT_HOSTS: tuple[str, ...] = (
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "*.openai.azure.com",
    "bedrock-runtime.*.amazonaws.com",
    "*-aiplatform.googleapis.com",
)
"""Provider hosts intercepted by default. ``*`` matches one DNS label part (no dots)."""

DEFAULT_IGNORE: tuple[str, ...] = ("user", "stream_options", "metadata.user_id")
"""Request body fields that change between identical calls and never belong in the key."""

REDACTED = "[REDACTED]"

_SECRET_QUERY_PARAMS = frozenset({"key", "api_key", "api-key", "apikey", "access_token", "token"})

# Credential shapes masked wherever they appear in a stored string. Same patterns, same order, as the TS twin.
# `[ \t]` rather than `\s` keeps both regex engines in agreement.
_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}"), REDACTED),
    (re.compile(r"Bearer[ \t]+[A-Za-z0-9._~+/=-]{8,}"), f"Bearer {REDACTED}"),
    (re.compile(r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}"), REDACTED),
    (re.compile(r"(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}"), REDACTED),
)

_DIGITS = re.compile(r"[0-9]+")

HostMatcher = Callable[[httpx.URL], bool]


def host_matcher(patterns: Sequence[str]) -> HostMatcher:
    """Compile host patterns. A pattern with a ``:`` also matches the port."""
    compiled: list[tuple[bool, re.Pattern[str]]] = []
    for p in patterns:
        lower = p.lower()
        source = "[^.:]+".join(re.escape(part) for part in lower.split("*"))
        compiled.append((":" in lower, re.compile(f"^{source}$")))

    def matches(url: httpx.URL) -> bool:
        host = url.host.lower()
        port = url.port if url.port is not None else (443 if url.scheme == "https" else 80)
        return any(pattern.match(f"{host}:{port}" if with_port else host) for with_port, pattern in compiled)

    return matches


def mask_secrets(s: str) -> str:
    """Mask credential-shaped substrings."""
    for pattern, replacement in _SECRET_PATTERNS:
        s = pattern.sub(replacement, s)
    return s


def mask_json(value: JsonValue) -> JsonValue:
    """Mask every string in a JSON value, in place, and return it."""
    if isinstance(value, str):
        return mask_secrets(value)
    if isinstance(value, list):
        for i, item in enumerate(value):
            value[i] = mask_json(item)
    elif isinstance(value, dict):
        for k, item in value.items():
            value[k] = mask_json(item)
    return value


def redact_path(pathname: str, query: str) -> str:
    """``pathname?query`` with credential query values replaced. Parameter order and encoding are kept."""
    if query == "":
        return pathname
    params: list[str] = []
    for pair in query.split("&"):
        name = pair.split("=", 1)[0]
        secret = unquote_plus(name).lower() in _SECRET_QUERY_PARAMS
        params.append(f"{name}={REDACTED}" if secret else pair)
    return f"{pathname}?{'&'.join(params)}"


def split_raw_path(url: httpx.URL) -> tuple[str, str]:
    """``(pathname, query)`` exactly as they go on the wire."""
    raw = url.raw_path.decode("ascii", errors="replace")
    pathname, _, query = raw.partition("?")
    return pathname, query


def decode_utf8(data: bytes) -> str:
    """UTF-8 text with invalid bytes replaced (U+FFFD) and any BOM kept."""
    return data.decode("utf-8", errors="replace")


def _reject_constant(name: str) -> object:
    raise ValueError(f"not JSON: {name}")


def parse_json(text: str) -> tuple[bool, JsonValue]:
    """Strict JSON parse with JavaScript's rules (no NaN or Infinity). Returns ``(ok, value)``."""
    try:
        return True, cast("JsonValue", json.loads(text, parse_constant=_reject_constant))
    except ValueError:
        return False, None


def parse_body(data: bytes | None) -> JsonValue | None:
    """Parse a body: JSON when it parses, the text otherwise. ``None`` for an empty body."""
    if not data:
        return None
    text = decode_utf8(data)
    ok, value = parse_json(text)
    return value if ok else text


def remove_path(value: JsonValue, segments: Sequence[str]) -> None:
    """Delete a dotted path in place. ``*`` matches every key or index; array items are never removed."""
    if not segments:
        return
    head, rest = segments[0], segments[1:]
    if isinstance(value, list):
        if not rest:
            return
        if head == "*":
            for item in value:
                remove_path(item, rest)
        elif _DIGITS.fullmatch(head) and int(head) < len(value):
            remove_path(value[int(head)], rest)
        return
    if not isinstance(value, dict):
        return
    keys = list(value) if head == "*" else [head] if head in value else []
    for k in keys:
        if rest:
            remove_path(value[k], rest)
        else:
            del value[k]


@dataclass(frozen=True, slots=True)
class NormalizedRequest:
    method: str
    host: str
    path: str
    body: JsonValue
    """``None`` when the request had no body."""


def normalize_request(method: str, url: httpx.URL, body: bytes | None, ignore: Sequence[str]) -> NormalizedRequest:
    """Turn a wire request into the parts of its match key: volatile fields dropped, credentials masked."""
    normalized = parse_body(body)
    if isinstance(normalized, dict):
        for path in ignore:
            remove_path(normalized, path.split("."))
    normalized = mask_json(normalized)
    pathname, query = split_raw_path(url)
    return NormalizedRequest(
        method=method.upper(),
        host=url.host.lower(),
        path=redact_path(pathname, query),
        body=normalized,
    )
