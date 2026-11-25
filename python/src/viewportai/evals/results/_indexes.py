"""Index files (``evals/index/v1``). The runs index (``<dir>/index.json`` plus ``index-<k>.json`` pages) is shared by
every process writing to the dir, so it is only rewritten under the lock, whole, with temp plus rename. The case and
attempt indexes of a run belong to the process running it. ``reindex`` rebuilds all of them from the run dirs."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast

from ._documents import Doc, as_doc, docs_of, document_text
from ._fs import with_lock, write_atomic
from ._layout import (
    ATTEMPT_FILE,
    INDEX_FILE,
    LOCK_FILE,
    PAGE_FILE,
    RESULTS_SCHEMAS,
    RUNS_PAGE_SIZE,
    attempt_file,
    case_dir_name,
    is_segment,
    page_path,
)

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

STATUSES = ("pass", "fail", "error", "skip", "xfail", "xpass")


def empty_counts() -> dict[str, int]:
    return dict.fromkeys(STATUSES, 0)


def _read_json(path: str) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _run_doc(v: object, run_id: str | None = None) -> Doc | None:
    d = as_doc(v)
    if d is None or d.get("$schema") != RESULTS_SCHEMAS["run"] or not isinstance(d.get("id"), str):
        return None
    return d if run_id is None or d["id"] == run_id else None


def run_summary(run: Mapping[str, Any]) -> Doc:
    """The runs-index entry for a run: enough for the run list without opening ``run.json``."""
    run_id: str = run["id"]
    tool = as_doc(run.get("tool"))
    out: Doc = {
        "id": run_id,
        "path": f"{run_id}/run.json",
        "index": f"{run_id}/{INDEX_FILE}",
        "status": run.get("status"),
        "started_at": run.get("started_at"),
        "mode": run.get("mode"),
        "language": tool.get("language") if tool is not None else None,
        "counts": run.get("counts"),
    }
    for k in ("ended_at", "duration_ms", "cases", "ok", "git", "tenant"):
        out[k] = run.get(k)
    return {k: v for k, v in out.items() if v is not None}


def _sorted_newest_first(items: Sequence[Doc]) -> list[Doc]:
    """``started_at`` descending, then id descending (ULIDs sort by time)."""
    return sorted(items, key=lambda x: (str(x.get("started_at")), str(x.get("id"))), reverse=True)


def read_runs_index(folder: str) -> list[Doc] | None:
    """Every entry across the runs index pages, or None when a page is unreadable (then the caller rescans)."""
    out: list[Doc] = []
    seen: set[str] = set()
    page = 0
    path: str | None = INDEX_FILE
    while path is not None:
        file = os.path.join(folder, path)
        if page == 0 and not os.path.exists(file):
            return []
        doc = as_doc(_read_json(file))
        if doc is None or doc.get("$schema") != RESULTS_SCHEMAS["index"] or doc.get("kind") != "runs":
            return None
        if not isinstance(doc.get("items"), list):
            return None
        for item in docs_of(doc["items"]):
            if isinstance(item.get("id"), str) and item["id"] not in seen:
                seen.add(item["id"])
                out.append(item)
        nxt = doc.get("next")
        path = nxt if isinstance(nxt, str) and nxt == page_path(page + 1) else None
        page += 1
    return out


def write_runs_index(folder: str, items: Sequence[Doc]) -> None:
    """Rewrite every page of the runs index (call under the lock). Pages beyond the new count are removed."""
    ordered = _sorted_newest_first(items)
    pages = max(1, -(-len(ordered) // RUNS_PAGE_SIZE))
    for page in range(pages):
        doc: Doc = {
            "$schema": RESULTS_SCHEMAS["index"],
            "kind": "runs",
            "page": page,
            "pages": pages,
            "items": ordered[page * RUNS_PAGE_SIZE : (page + 1) * RUNS_PAGE_SIZE],
        }
        if page > 0:
            doc["prev"] = page_path(page - 1)
        if page + 1 < pages:
            doc["next"] = page_path(page + 1)
        write_atomic(os.path.join(folder, page_path(page)), document_text(doc))
    for name in os.listdir(folder):
        m = PAGE_FILE.fullmatch(name)
        if m and int(m.group(1)) >= pages:
            os.unlink(os.path.join(folder, name))


def scan_runs(folder: str) -> list[Doc]:
    """Every run dir with a readable ``run.json``, as run documents."""
    if not os.path.isdir(folder):
        return []
    out: list[Doc] = []
    for entry in os.scandir(folder):
        if not entry.is_dir(follow_symlinks=False) or not is_segment(entry.name):
            continue
        run = _run_doc(_read_json(os.path.join(folder, entry.name, "run.json")), entry.name)
        if run is not None:
            out.append(run)
    return out


def upsert_run(folder: str, run: Mapping[str, Any], *, timeout_s: float = 10.0) -> None:
    """Add or replace one run in the runs index, under the lock. A missing or unreadable index is rebuilt by
    scanning."""

    def update() -> None:
        items = read_runs_index(folder)
        if items is None:
            items = [run_summary(r) for r in scan_runs(folder)]
        summary = run_summary(run)
        write_runs_index(folder, [*(x for x in items if x.get("id") != summary["id"]), summary])

    with_lock(folder, LOCK_FILE, update, timeout_s=timeout_s)


# ---------------------------------------------------------------- case and attempt indexes


@dataclass(slots=True)
class AttemptEntry:
    n: int
    status: str
    retries: int | None = None
    latency_ms: float | None = None
    world: bool = False
    invariants: bool = False
    diff: bool = False


def attempts_index(run_id: str, case_id: str, attempts: Sequence[AttemptEntry]) -> Doc:
    items: list[Doc] = []
    for a in sorted(attempts, key=lambda a: a.n):
        item: Doc = {"n": a.n, "status": a.status, "trajectory": attempt_file(a.n, "trajectory")}
        if a.retries is not None:
            item["retries"] = a.retries
        if a.latency_ms is not None:
            item["latency_ms"] = a.latency_ms
        if a.world:
            item["world"] = attempt_file(a.n, "world")
        if a.invariants:
            item["invariants"] = attempt_file(a.n, "invariants")
        if a.diff:
            item["diff"] = attempt_file(a.n, "diff")
        items.append(item)
    return {"$schema": RESULTS_SCHEMAS["index"], "kind": "attempts", "run": run_id, "case": case_id, "items": items}


@dataclass(slots=True)
class CaseEntry:
    id: str
    dir: str
    status: str
    done: bool = False
    file: str | None = None
    tags: list[str] | None = None
    passes: int | None = None
    required: int | None = None
    total: int | None = None
    duration_ms: float | None = None


def cases_index(run_id: str, cases: Sequence[CaseEntry]) -> Doc:
    items: list[Doc] = []
    for c in cases:
        item: Doc = {
            "id": c.id,
            "dir": f"cases/{c.dir}",
            "attempts": f"cases/{c.dir}/{INDEX_FILE}",
            "status": c.status,
        }
        if c.done:
            item["verdict"] = f"cases/{c.dir}/verdict.json"
        for k in ("file", "tags", "passes", "required", "total", "duration_ms"):
            v = getattr(c, k)
            if v is not None:
                item[k] = v
        items.append(item)
    return {"$schema": RESULTS_SCHEMAS["index"], "kind": "cases", "run": run_id, "items": items}


def _first_line(path: str) -> str | None:
    try:
        with open(path, "rb") as f:
            line = f.readline(1024 * 1024)
    except OSError:
        return None
    return line.decode("utf-8", "replace") if line.endswith(b"\n") else None


def _header_latency(path: str) -> float | None:
    line = _first_line(path)
    if line is None:
        return None
    try:
        header = json.loads(line)
    except ValueError:
        return None
    head = as_doc(header)
    lat = head.get("latency_ms") if head is not None else None
    return lat if isinstance(lat, int | float) and not isinstance(lat, bool) else None


def _attempt_entry(n: int, result: Doc | None, running: bool, verdict: Doc | None) -> AttemptEntry:
    if result is not None:
        retries = result.get("retries")
        status = "passed" if result.get("passed") is True else "failed"
        return AttemptEntry(n, status, retries=retries if isinstance(retries, int) else None)
    return AttemptEntry(n, "running" if running and verdict is None else "incomplete")


def rebuild_run_indexes(folder: str, run: Mapping[str, Any]) -> int:  # noqa: PLR0912, PLR0915 - mirrors indexes.ts
    """Rebuild one run's case and attempt indexes from its files. Returns the number of cases."""
    run_id: str = run["id"]
    run_dir = os.path.join(folder, run_id)
    cases_dir = os.path.join(run_dir, "cases")
    running = run.get("status") == "running"
    report = as_doc(_read_json(os.path.join(run_dir, "report.json")))
    durations: dict[str, float] = {}
    order: list[str] = []
    for rv in docs_of(report.get("verdicts")) if report is not None else []:
        if not isinstance(rv.get("id"), str):
            continue
        name = case_dir_name(rv["id"])
        order.append(name)
        if isinstance(rv.get("duration_ms"), int | float):
            durations[name] = rv["duration_ms"]
    names = (
        sorted(e.name for e in os.scandir(cases_dir) if e.is_dir(follow_symlinks=False) and is_segment(e.name))
        if os.path.isdir(cases_dir)
        else []
    )
    names.sort(key=lambda n: order.index(n) if n in order else len(order))
    entries: list[CaseEntry] = []
    for name in names:
        case_dir = os.path.join(cases_dir, name)
        v = as_doc(_read_json(os.path.join(case_dir, "verdict.json")))
        if v is not None and not isinstance(v.get("id"), str):
            v = None
        runs: list[object] = (
            cast("list[object]", v["runs"]) if v is not None and isinstance(v.get("runs"), list) else []
        )
        attempts: dict[int, AttemptEntry] = {}
        for file in os.listdir(case_dir):
            m = ATTEMPT_FILE.fullmatch(file)
            if not m:
                continue
            n = int(m.group(1))
            a = attempts.get(n) or _attempt_entry(n, as_doc(runs[n - 1]) if n <= len(runs) else None, running, v)
            kind = m.group(2)
            if kind == "trajectory.jsonl":
                a.latency_ms = _header_latency(os.path.join(case_dir, file))
            elif kind == "world.json":
                a.world = True
            elif kind == "invariants.json":
                a.invariants = True
            else:
                a.diff = True
            attempts[n] = a
        case_id: str = v["id"] if v is not None else name
        index = attempts_index(run_id, case_id, list(attempts.values()))
        write_atomic(os.path.join(case_dir, INDEX_FILE), document_text(index))
        status = str(v["status"]) if v is not None else "running" if running else "incomplete"
        entry = CaseEntry(case_id, name, status, done=v is not None)
        if v is not None:
            if isinstance(v.get("file"), str):
                entry.file = v["file"]
            if isinstance(v.get("tags"), list):
                entry.tags = [str(t) for t in cast("list[object]", v["tags"])]
            for k in ("passes", "required", "total"):
                if isinstance(v.get(k), int):
                    setattr(entry, k, v[k])
        entry.duration_ms = durations.get(name)
        entries.append(entry)
    write_atomic(os.path.join(run_dir, INDEX_FILE), document_text(cases_index(run_id, entries)))
    return len(entries)


@dataclass(frozen=True, slots=True)
class ReindexResult:
    runs: int
    cases: int


def reindex(folder: str, *, timeout_s: float = 10.0) -> ReindexResult:
    """Rebuild every index from the run dirs (``viewport-evals results reindex``). Runs still ``running`` keep the case
    and attempt indexes their writer maintains; only their runs-index entry is refreshed."""

    def rebuild() -> ReindexResult:
        runs = scan_runs(folder)
        cases = sum(rebuild_run_indexes(folder, r) for r in runs if r.get("status") != "running")
        write_runs_index(folder, [run_summary(r) for r in runs])
        return ReindexResult(len(runs), cases)

    return with_lock(folder, LOCK_FILE, rebuild, timeout_s=timeout_s)
