"""Production traces to trajectory v1: the library behind ``viewport-evals import``. Every tool call keeps its real
arguments and result, so ``replay: {tools: recorded}`` can serve them back.

.. code-block:: python

    from viewportai.evals import import_traces

    [trace] = import_traces("langfuse:8f2c...")       # keys from LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY
    local = import_traces("exports/trace.json")       # any supported file, offline

Same sources, detection, stitching, redaction and sampling as ts/src/import/index.ts.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any, cast

import httpx

from .._errors import ViewportEvalsError
from .._replay.normalize import REDACTED, mask_json
from .._util import sha256_hex
from ..otel import otlp_spans, trajectories_from_spans
from ._braintrust import braintrust_traces, is_braintrust
from ._common import MAX_IMPORT_DEPTH, ImportedTrace, TraceFormat, arr, json_depth, obj, parse_timestamp, prompt_of
from ._fetch import VENDORS, Vendor, fetch_traces
from ._langfuse import is_langfuse, langfuse_traces
from ._langsmith import is_langsmith, langsmith_traces
from ._segments import is_record, segment_records, split_segment, traces_from_records

__all__ = [
    "DEFAULT_REDACT_KEYS",
    "ImportedTrace",
    "TraceFormat",
    "braintrust_traces",
    "import_traces",
    "langfuse_traces",
    "langsmith_traces",
    "parse_source",
    "parse_timestamp",
    "parse_traces",
    "prompt_of",
    "redact_trajectory",
    "sample_traces",
    "traces_from_document",
]

Records = list[dict[str, Any]]


def _fail(message: str) -> ViewportEvalsError:
    return ViewportEvalsError("evals.import_invalid", message)


def _is_trajectory(v: object) -> bool:
    o = obj(v)
    events = arr(o.get("events"))
    return isinstance(o.get("events"), list) and all(isinstance(obj(e).get("type"), str) for e in events)


def _as_trajectory(t: Any) -> ImportedTrace:
    out: ImportedTrace = {"format": "trajectory", "trajectory": t}
    if isinstance(t.get("id"), str):
        out = {"id": t["id"], **out}
    return out


def traces_from_document(doc: object) -> list[ImportedTrace] | None:  # noqa: PLR0911 - one return per format
    """One parsed JSON document to traces, or None when its shape is not one the importers read."""
    if _is_trajectory(doc):
        return [_as_trajectory(doc)]
    items = arr(doc)
    if items and all(_is_trajectory(t) for t in items):
        return [_as_trajectory(t) for t in items]
    if isinstance(obj(doc).get("resourceSpans"), list):
        return [
            {"id": tid, "format": "otlp", "trajectory": {**t, "id": tid}}
            for tid, t in trajectories_from_spans(otlp_spans(doc))
        ]
    if is_braintrust(doc):
        return braintrust_traces(doc)
    if is_langsmith(doc):
        return langsmith_traces(doc)
    if is_langfuse(doc):
        return langfuse_traces(doc)
    if items and all(is_record(r) for r in items):
        return traces_from_records(cast("Records", items), "records")
    return None


def _json_lines(text: str, name: str) -> list[Any]:
    """JSONL lines. A torn final line is dropped when every other line is a trajectory store record."""
    out: list[Any] = []
    torn: int | None = None
    for i, line in enumerate(re.split(r"\r?\n", text)):
        if not line.strip():
            continue
        if torn is not None:
            raise _fail(f"{name}:{torn + 1}: invalid JSON")
        try:
            out.append(json.loads(line))
        except ValueError:
            torn = i
    if torn is not None and not (out and all(is_record(r) for r in out)):
        raise _fail(f"{name}:{torn + 1}: invalid JSON")
    return out


def _read_text(text: str, name: str) -> tuple[Records | None, list[ImportedTrace] | None]:
    trimmed = text.strip()
    if not trimmed:
        raise _fail(f"{name}: empty file")
    if json_depth(trimmed) > MAX_IMPORT_DEPTH:
        raise _fail(f"{name}: JSON nested deeper than {MAX_IMPORT_DEPTH} levels")
    try:
        whole = json.loads(trimmed)
    except ValueError:
        pass
    else:
        traces = traces_from_document(whole)
        if traces is None:
            raise _fail(f"{name}: not a trajectory, OTLP JSON, or a Langfuse, LangSmith or Braintrust export")
        if not traces:
            otlp = isinstance(obj(whole).get("resourceSpans"), list)
            raise _fail(
                f"{name}: no GenAI spans (gen_ai.operation.name chat, execute_tool, invoke_agent) found"
                if otlp
                else f"{name}: no traces found"
            )
        return None, traces
    lines = _json_lines(trimmed, name)
    if lines and all(is_record(r) for r in lines):
        return lines, None
    segment = split_segment(lines)
    if segment is not None:
        return segment_records(segment[0], segment[1], name), None
    traces = traces_from_document(lines)
    if not traces:
        raise _fail(
            f'{name}: JSONL must be trajectory store records, a header line without "events" then one event per '
            "line, or vendor records"
        )
    return None, traces


def _segments_of(records: Records) -> TraceFormat:
    return "records" if any(r.get("kind") == "start" for r in records) else "segments"


def parse_traces(text: str, name: str = "<input>") -> list[ImportedTrace]:
    """Parse one file's text into traces."""
    records, traces = _read_text(text, name)
    if traces is not None:
        return traces
    records = records or []
    return traces_from_records(records, _segments_of(records))


def _files_under(root: Path) -> Iterable[Path]:
    for entry in root.iterdir():
        if entry.name.startswith("."):
            continue
        if entry.is_dir():
            yield from _files_under(entry)
        elif entry.suffix in (".json", ".jsonl", ".ndjson"):
            yield entry


def _read_directory(root: Path) -> list[ImportedTrace]:
    # Sorted by the POSIX relative name, as TypeScript sorts them, so the order is the same on every OS.
    files = sorted(_files_under(root), key=lambda f: f.relative_to(root).as_posix())
    if not files:
        raise _fail(f"{root}: no .json or .jsonl files")
    records: Records = []
    traces: list[ImportedTrace] = []
    for f in files:
        got_records, got_traces = _read_text(f.read_text("utf-8"), f.relative_to(root).as_posix())
        records.extend(got_records or [])
        traces.extend(got_traces or [])
    return [*(traces_from_records(records, _segments_of(records)) if records else []), *traces]


DEFAULT_REDACT_KEYS: tuple[str, ...] = (
    "authorization",
    "api_key",
    "apikey",
    "x-api-key",
    "password",
    "secret",
    "access_token",
    "refresh_token",
    "cookie",
    "set-cookie",
)


def redact_trajectory(t: Mapping[str, Any], keys: Sequence[str] = ()) -> dict[str, Any]:
    """A redacted copy: values under any key in ``keys`` (plus the defaults, case-insensitively) become
    ``[REDACTED]``, and API-key and bearer shapes in every string are masked, as fixtures are."""
    drop = {k.lower() for k in (*DEFAULT_REDACT_KEYS, *keys)}

    def walk(v: object) -> object:
        xs, o = arr(v), obj(v)
        if isinstance(v, list):
            return [walk(x) for x in xs]
        if isinstance(v, Mapping):
            # A core secret marker ([redacted hmac:...]) is already redacted and stays as is, so stubs still match it.
            return {k: REDACTED if k.lower() in drop and not _is_marker(x) else walk(x) for k, x in o.items()}
        return v

    return cast("dict[str, Any]", mask_json(cast("Any", walk(t))))


_MARKER = re.compile(r"\[redacted hmac:[0-9a-f]{12}\]")


def _is_marker(v: object) -> bool:
    return isinstance(v, str) and _MARKER.fullmatch(v) is not None


def sample_traces(traces: Sequence[ImportedTrace], n: int) -> list[ImportedTrace]:
    """``n`` traces picked by ``sha256(id)`` order, kept in their original order (see the TypeScript twin)."""
    if isinstance(n, bool) or n < 1:
        raise _fail(f"--sample takes a positive integer, got {n}")
    keyed = [(sha256_hex(t.get("id") or str(obj(t.get("trajectory")).get("id") or i)), i) for i, t in enumerate(traces)]
    picked = {i for _, i in sorted(keyed)[:n]}
    return [t for i, t in enumerate(traces) if i in picked]


def parse_source(source: str) -> tuple[Vendor, str] | None:
    """The vendor and trace id of ``langfuse:<id>``-style sources, or None for a path."""
    m = re.match(r"^([a-z]+):(.+)$", source, re.DOTALL)
    if not m or m.group(1) not in VENDORS:
        return None
    return cast("Vendor", m.group(1)), m.group(2)


def import_traces(
    source: str,
    *,
    cwd: str | os.PathLike[str] | None = None,
    env: Mapping[str, str | None] | None = None,
    client: httpx.Client | None = None,
    redact: Sequence[str] = (),
) -> list[ImportedTrace]:
    """Import traces from a vendor, a file or a directory, redacted."""
    ref = parse_source(source)
    if ref is not None:
        own = client is None
        http = client or httpx.Client(timeout=30)
        try:
            traces = fetch_traces(ref[0], ref[1], env=os.environ if env is None else env, client=http)
        finally:
            if own:
                http.close()
    else:
        path = Path(cwd or os.getcwd()) / source
        if path.is_dir():
            traces = _read_directory(path)
        elif path.is_file():
            traces = parse_traces(path.read_text("utf-8"), source)
        else:
            raise _fail(f"{source}: no such file or directory (online sources are langfuse:, langsmith:, braintrust:)")
    return [{**t, "trajectory": redact_trajectory(t["trajectory"], redact)} for t in traces]
