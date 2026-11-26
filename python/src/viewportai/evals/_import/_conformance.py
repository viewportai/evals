"""Import vectors (spec/conformance/import), as ts/src/import/conformance.ts runs them."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import import_traces, sample_traces

if TYPE_CHECKING:
    from collections.abc import Mapping


def run_import_vector(file: str | Path, v: Mapping[str, Any]) -> object:
    traces = import_traces(str(Path(file).parent / v["source"]), redact=list(v.get("redact") or []))
    if v.get("sample") is not None:
        traces = sample_traces(traces, int(v["sample"]))
    return traces
