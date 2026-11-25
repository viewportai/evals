"""The results directory layout (DESIGN 20.7, 20.10). Same names as ``ts/src/report/results/layout.ts``, so a
TypeScript run and a Python run can share a directory.

::

    <dir>/index.json                                     evals/index/v1 kind runs: newest 500, newest first
    <dir>/index-<k>.json                                 older pages
    <dir>/.index.lock                                    exclusive lock while the runs index is rewritten
    <dir>/<run>/run.json                                 evals/run/v1
    <dir>/<run>/report.json                              evals/report/v1, at the end
    <dir>/<run>/index.json                               evals/index/v1 kind cases
    <dir>/<run>/cases/<case>/verdict.json                evals/verdict/v1, no timing fields
    <dir>/<run>/cases/<case>/index.json                  evals/index/v1 kind attempts
    <dir>/<run>/cases/<case>/attempt-<n>.trajectory.jsonl   header line, then one event per line
    <dir>/<run>/cases/<case>/attempt-<n>.world.json      evals/world/v1
    <dir>/<run>/cases/<case>/attempt-<n>.invariants.json evals/invariants/v1
    <dir>/<run>/cases/<case>/attempt-<n>.diff.json       evals/trajectory_diff/v1
"""

from __future__ import annotations

import hashlib
import re
from typing import Final, Literal

_BASE = "https://getviewport.com/schemas/evals"

RESULTS_SCHEMAS: Final = {
    "run": f"{_BASE}/run/v1.json",
    "index": f"{_BASE}/index/v1.json",
    "verdict": f"{_BASE}/verdict/v1.json",
    "world": f"{_BASE}/world/v1.json",
    "invariants": f"{_BASE}/invariants/v1.json",
    "diff": f"{_BASE}/trajectory_diff/v1.json",
}

RUNS_PAGE_SIZE: Final = 500
"""Runs per page of the runs index."""
LOCK_FILE: Final = ".index.lock"
INDEX_FILE: Final = "index.json"

_SEGMENT_SOURCE = r"[A-Za-z0-9][A-Za-z0-9._-]*"
_SEGMENT = re.compile(rf"^{_SEGMENT_SOURCE}$")
_MAX_SEGMENT = 100

PAGE_FILE: Final = re.compile(r"^index-([1-9][0-9]*)\.json$")
ATTEMPT_FILE: Final = re.compile(
    r"^attempt-([1-9][0-9]*)\.(trajectory\.jsonl|world\.json|invariants\.json|diff\.json)$"
)
_LAYOUT = re.compile(
    "|".join(
        [
            r"^index(?:-[1-9][0-9]*)?\.json$",
            rf"^{_SEGMENT_SOURCE}/(?:run|report|index)\.json$",
            rf"^{_SEGMENT_SOURCE}/cases/{_SEGMENT_SOURCE}/(?:verdict|index)\.json$",
            rf"^{_SEGMENT_SOURCE}/cases/{_SEGMENT_SOURCE}/attempt-[1-9][0-9]*"
            r"\.(?:trajectory\.jsonl|world\.json|invariants\.json|diff\.json)$",
        ]
    )
)

AttemptKind = Literal["trajectory", "world", "invariants", "diff"]


def is_segment(s: str) -> bool:
    """A name the layout may use for a run or case directory: starts with a letter or digit, so never a dotfile."""
    return len(s) <= _MAX_SEGMENT and _SEGMENT.fullmatch(s) is not None


def case_dir_name(case_id: str) -> str:
    """The directory name for a case id: the id itself when it is a safe path segment, else the id with every other
    character (code point) replaced by ``_`` plus the first 12 hex digits of its sha256."""
    if is_segment(case_id):
        return case_id
    cleaned = re.sub(r"^[^A-Za-z0-9]+", "", re.sub(r"[^A-Za-z0-9._-]", "_", case_id))[:64]
    return f"{cleaned or 'case'}-{hashlib.sha256(case_id.encode()).hexdigest()[:12]}"


def page_path(page: int) -> str:
    return INDEX_FILE if page == 0 else f"index-{page}.json"


def attempt_file(n: int, kind: AttemptKind) -> str:
    return f"attempt-{n}.trajectory.jsonl" if kind == "trajectory" else f"attempt-{n}.{kind}.json"


def is_results_path(rel: str) -> bool:
    """True when ``rel`` (a ``/``-separated path relative to the results dir) names a file of the layout. Everything
    else, including dotfiles, the lock, temp files, ``..`` and any HTML or script, is refused by every server."""
    if _LAYOUT.fullmatch(rel) is None:
        return False
    return all(len(s) <= _MAX_SEGMENT and not s.startswith(".") for s in rel.split("/"))


def results_content_type(rel: str) -> str:
    """``application/x-ndjson`` for ``.jsonl``, ``application/json`` for ``.json``."""
    return "application/x-ndjson" if rel.endswith(".jsonl") else "application/json"
