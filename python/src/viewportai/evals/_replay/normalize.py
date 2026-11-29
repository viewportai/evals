"""Request normalization shared by every interceptor.

Which hosts are intercepted, how a request becomes a match key, and what is masked before anything is stored.
The TypeScript twin is ``ts/src/replay/normalize.ts``; keep them in step.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, TypeVar, cast
from urllib.parse import unquote_plus

import httpx
from viewportai.core import format_number

if TYPE_CHECKING:
    from .key import JsonValue

T = TypeVar("T")

DEFAULT_HOSTS: tuple[str, ...] = (
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "*.openai.azure.com",
    "*.services.ai.azure.com",
    "*.cognitiveservices.azure.com",
    "*.models.ai.azure.com",
    "*.*.models.ai.azure.com",
    "models.inference.ai.azure.com",
    "bedrock-runtime.*.amazonaws.com",
    "bedrock-runtime-fips.*.amazonaws.com",
    "aiplatform.googleapis.com",
    "*-aiplatform.googleapis.com",
    "openrouter.ai",
    "api.portkey.ai",
    "aigw.portkey.ai",
    "api.groq.com",
    "api.mistral.ai",
    "api.together.xyz",
    "api.together.ai",
    "us-api.together.ai",
    "api.fireworks.ai",
    "api.deepseek.com",
    "api.x.ai",
    "api.cerebras.ai",
)
"""Provider hosts recorded and replayed by default. ``*`` matches one DNS label part (no dots).

Self-hosted gateways (LiteLLM, a private Portkey, vLLM) have no fixed host: add theirs to ``replay.hosts``, or
``wrap()`` the client, which registers its base URL host. The TypeScript twin lists the same hosts in the same order.
"""

DEFAULT_IGNORE: tuple[str, ...] = ("user", "stream_options", "metadata.user_id")
"""Request body fields that change between identical calls and never belong in the key."""

REDACTED = "[REDACTED]"

_SECRET_QUERY_PARAMS = frozenset({"key", "api_key", "api-key", "apikey", "access_token", "token"})

# Credential shapes masked wherever they appear in a stored string. Same patterns, same order, as the TS twin;
# spec/conformance/replay/redact.yaml pins both. Explicit character classes rather than `\s` keep both regex engines
# in agreement. `\1` in a replacement is the part kept before the secret (a URL's scheme, a secret's name).
_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    # URL credentials: scheme://user:password@host keeps the scheme and host.
    (re.compile(r"([A-Za-z][A-Za-z0-9+.-]*://)[^ \t\r\n/:@]+:[^ \t\r\n/@]+@"), rf"\1{REDACTED}@"),
    # OpenAI (sk-, sk-proj-) and Anthropic (sk-ant-) keys.
    (re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}"), REDACTED),
    # Stripe secret and restricted keys, live and test (a test key still unlocks test-mode data), and webhook signing
    # secrets. Obvious placeholders (YOUR, EXAMPLE, example, xxxx in the key) stay readable.
    (
        re.compile(
            r"(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_(?![A-Za-z0-9]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9]{10,}"
        ),
        REDACTED,
    ),
    (
        re.compile(r"(?<![A-Za-z0-9])whsec_(?![A-Za-z0-9+/=]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9+/=]{16,}"),
        REDACTED,
    ),
    # GitHub tokens: personal (ghp_), OAuth (gho_), user-to-server (ghu_), server (ghs_), refresh (ghr_), fine-grained.
    (re.compile(r"(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}"), REDACTED),
    (re.compile(r"(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}"), REDACTED),
    # Slack bot, app, user and refresh tokens.
    (re.compile(r"(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{10,}"), REDACTED),
    # Groq (gsk_), xAI (xai-) and Hugging Face (hf_) keys.
    (re.compile(r"(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{20,}"), REDACTED),
    (re.compile(r"(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20,}"), REDACTED),
    (re.compile(r"(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}"), REDACTED),
    # Google OAuth access tokens.
    (re.compile(r"(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,}"), REDACTED),
    # JSON Web Tokens: header.payload.signature, both JSON parts base64url of an object.
    (re.compile(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+"), REDACTED),
    # Bearer tokens, except obvious placeholders (Bearer YOUR_API_KEY).
    (re.compile(r"Bearer[ \t]+(?!YOUR_|<)[A-Za-z0-9._~+/=-]{8,}"), f"Bearer {REDACTED}"),
    (re.compile(r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}"), REDACTED),
    # AWS secret access keys (40 characters of base64) only where they are named as one or follow an access key id, so
    # other 40-character strings (hashes, ids) stay readable. Placeholders as above, which keeps AWS's documented
    # example key readable.
    (
        re.compile(
            r"((?:[Ss]ecret[_-]?[Aa]ccess[_-]?[Kk]ey|SECRET[_-]?ACCESS[_-]?KEY)[\"']?[ \t]*[:=][ \t]*[\"']?)"
            r"(?![A-Za-z0-9/+]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])"
        ),
        rf"\1{REDACTED}",
    ),
    (
        re.compile(
            r"((?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}[^A-Za-z0-9/+]{1,8})"
            r"(?![A-Za-z0-9/+]*(?:YOUR|EXAMPLE|example|[xX]{4}))[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])"
        ),
        rf"\1{REDACTED}",
    ),
    # AWS access key ids: long-term (AKIA) and temporary (ASIA).
    (re.compile(r"(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}"), REDACTED),
)

_DIGITS = re.compile(r"[0-9]+")

HostMatcher = Callable[[httpx.URL], bool]
HostPortMatcher = Callable[[str, int], bool]
"""Match a bare host (no brackets) and port."""

_LOOPBACK_V4 = re.compile(r"127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}")


def _bare(host: str) -> str:
    h = host.lower()
    return h[1:-1] if h.startswith("[") and h.endswith("]") else h


def is_loopback(host: str) -> bool:
    """Whether a host (name or address, IPv6 with or without brackets) is the loopback interface."""
    h = _bare(host)
    return h in ("localhost", "::1", "0:0:0:0:0:0:0:1") or _LOOPBACK_V4.fullmatch(h) is not None


def host_port_matcher(patterns: Sequence[str], loopback_alias: bool = False) -> HostPortMatcher:
    """Compile host patterns to a ``(host, port)`` matcher.

    A pattern with a ``:`` after its host also matches the port; IPv6 patterns go in brackets (``[::1]:8080``).
    With ``loopback_alias``, the pattern ``localhost`` also matches every loopback address, since some transports
    only see the resolved address.
    """
    compiled: list[tuple[re.Pattern[str], int | None, bool]] = []
    for p in patterns:
        lower = p.lower()
        bracket = lower.index("]") if lower.startswith("[") and "]" in lower else -1
        if bracket > 0:
            host, port_part = lower[1:bracket], lower[bracket + 1 :].removeprefix(":")
        else:
            host, _, port_part = lower.partition(":")
        source = "[^.:]+".join(re.escape(part) for part in host.split("*"))
        port = None if port_part in ("", "*") else int(port_part)
        compiled.append((re.compile(f"^{source}$"), port, loopback_alias and host == "localhost"))

    def matches(raw_host: str, port: int) -> bool:
        host = _bare(raw_host)
        return any(
            (want is None or want == port) and (pattern.match(host) is not None or (loopback and is_loopback(host)))
            for pattern, want, loopback in compiled
        )

    return matches


BLACKHOLE_PROXY = "http://127.0.0.1:9"
"""A loopback port nothing listens on: a proxy there refuses every connection at once."""


def blackhole_env(allow_hosts: Sequence[str]) -> dict[str, str]:
    """Environment for a child process started under strict replay.

    Every proxy variable (both cases, as curl reads only lowercase ``http_proxy``) points at a closed loopback port,
    and ``NO_PROXY`` lists the allowed hosts, ports dropped, ``*.example.com`` as ``.example.com``, ``localhost``
    with its loopback addresses. Pinned by spec/conformance/replay/child-env.yaml.
    """
    exempt: list[str] = []
    for pattern in allow_hosts:
        lower = pattern.lower()
        bracket = lower.index("]") if lower.startswith("[") and "]" in lower else -1
        host = lower[1:bracket] if bracket > 0 else lower.split(":")[0]
        if host == "localhost":
            exempt += ["localhost", "127.0.0.1", "::1"]
        elif host.startswith("*.") and "*" not in host[2:]:
            exempt.append(host[1:])
        elif host and "*" not in host:
            exempt.append(host)
    no_proxy = ",".join(dict.fromkeys(exempt))
    env: dict[str, str] = {}
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env[name] = BLACKHOLE_PROXY
        env[name.lower()] = BLACKHOLE_PROXY
    env["NO_PROXY"] = no_proxy
    env["no_proxy"] = no_proxy
    return env


def default_port(scheme: str) -> int:
    """The default port of a URL scheme (``https``, ``http``, ``wss``...)."""
    return 443 if scheme in ("https", "wss") else 80


def url_port(url: httpx.URL) -> int:
    return url.port if url.port is not None else default_port(url.scheme)


def host_matcher(patterns: Sequence[str], loopback_alias: bool = False) -> HostMatcher:
    """Compile host patterns to a URL matcher. A pattern with a ``:`` also matches the port."""
    match = host_port_matcher(patterns, loopback_alias)
    return lambda url: match(url.host, url_port(url))


Egress = Literal["serve", "allow", "block"]
"""What strict replay does with a connection: ``serve`` it from the session (a provider host), ``allow`` it (listed
in ``replay.allow_hosts``), or ``block`` it. Outside strict replay nothing is blocked."""


def egress_decision(
    host: str, port: int, match_provider: HostPortMatcher, match_allow: HostPortMatcher, strict: bool
) -> Egress:
    if match_provider(host, port):
        return "serve"
    if not strict or match_allow(host, port):
        return "allow"
    return "block"


def mask_secrets(s: str) -> str:
    """Mask credential-shaped substrings."""
    for pattern, replacement in _SECRET_PATTERNS:
        s = pattern.sub(replacement, s)
    return s


def mask_deep(value: T) -> T:
    """A deep copy of any JSON-like value with every string masked. Records are not mutated."""
    if isinstance(value, str):
        return cast("T", mask_secrets(value))
    if isinstance(value, list | tuple):
        return cast("T", [mask_deep(v) for v in cast("Sequence[object]", value)])
    if isinstance(value, dict):
        return cast("T", {k: mask_deep(v) for k, v in cast("dict[str, object]", value).items()})
    return value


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


def decode_utf8_strict(data: bytes) -> str | None:
    """UTF-8 text, or ``None`` when the bytes are not valid UTF-8. Lone surrogates count as invalid, as in JS."""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


_TEXTUAL_TYPE = re.compile(
    r"(?:text/|application/(?:json|xml|javascript|x-www-form-urlencoded|x-ndjson|jsonl|graphql)\b"
    r"|[a-z]+/[a-z0-9.+-]*\+(?:json|xml)\b)"
)


def is_textual_type(content_type: str | None) -> bool:
    """Whether a response with this content type is text. No content type counts as text; the bytes decide."""
    return content_type is None or _TEXTUAL_TYPE.match(content_type.strip().lower()) is not None


_NUMBER_TOKEN = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


def json_numbers_lossless(text: str) -> bool:
    """Whether every number in a JSON text survives a parse and print unchanged (ECMAScript number printing).

    ``1.0``, ``1e5`` and integers past 2^53 do not, so a body holding them is stored as its raw text and served byte
    for byte. Same rule as the TS twin, so a fixture stores the same form whichever language recorded it.
    """
    in_string = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_string:
            if ch == "\\":
                i += 1
            elif ch == '"':
                in_string = False
        elif ch == '"':
            in_string = True
        elif ch == "-" or "0" <= ch <= "9":
            m = _NUMBER_TOKEN.match(text, i)
            if m is None or format_number(float(m.group())) != m.group():
                return False
            i = m.end() - 1
        i += 1
    return True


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
