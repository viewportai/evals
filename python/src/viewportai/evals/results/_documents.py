"""The per-case documents of the results directory, as pure functions of a verdict and a trajectory. TypeScript
builds the same documents; ``verdict.json``, ``attempt-<n>.world.json`` and ``attempt-<n>.invariants.json`` are
byte-identical across the two languages for the same run (DESIGN 20.10 item 9), which is why:

- ``verdict.json`` carries no timing (``duration_ms`` and ``stats.latency_ms`` live in the indexes and the trajectory);
- events are referenced by their index in the attempt trajectory, never by id (ids are random per run);
- every document is core ``stable_json`` with a 2-space indent and a trailing newline.
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any, cast

from viewportai.core import stable_json

from .._invariants.evaluate import assert_invariants, find_violations
from ._layout import RESULTS_SCHEMAS

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

Doc = dict[str, Any]


def as_doc(v: object) -> Doc | None:
    """``v`` as a JSON object, or None."""
    return cast("Doc", v) if isinstance(v, dict) else None


def docs_of(v: object) -> list[Doc]:
    """The JSON objects in ``v`` when it is a list, else nothing."""
    return [d for x in cast("list[object]", v) if (d := as_doc(x)) is not None] if isinstance(v, list) else []


def document_text(doc: object) -> str:
    """The exact bytes of a JSON document in the results directory."""
    return stable_json(doc, indent=2) + "\n"


def display_path(file: str, cwd: str | None = None) -> str:
    """A case file as the results show it: relative to ``cwd`` (case files are loaded relative to the process working
    directory, which a host may not share), ``/`` separators."""
    rel = file if cwd is None else (os.path.relpath(os.path.abspath(file), cwd) or file)
    return rel.replace(os.sep, "/") if os.sep != "/" else rel


def verdict_document(v: Mapping[str, Any], cwd: str | None = None) -> Doc:
    """``verdict.json``: the verdict without trajectories and timing."""
    doc: Doc = {"$schema": RESULTS_SCHEMAS["verdict"]}
    doc.update({k: x for k, x in v.items() if k not in ("$schema", "duration_ms", "runs")})
    doc["runs"] = [
        {
            **{k: x for k, x in run.items() if k not in ("trajectory", "stats")},
            "stats": {k: x for k, x in run["stats"].items() if k != "latency_ms"},
        }
        for run in v["runs"]
    ]
    if v.get("file") is not None:
        doc["file"] = display_path(v["file"], cwd)
    return doc


def trajectory_header(t: Mapping[str, Any]) -> Doc:
    """The first line of ``attempt-<n>.trajectory.jsonl``: the trajectory without its events."""
    return {k: x for k, x in t.items() if k != "events"}


def trajectory_text(t: Mapping[str, Any]) -> str:
    """``attempt-<n>.trajectory.jsonl``: the header line, then one event per line."""
    return "".join(stable_json(x) + "\n" for x in [trajectory_header(t), *t.get("events", [])])


def _events(t: Mapping[str, Any]) -> list[Doc]:
    return docs_of(t.get("events"))


def _tool_call_of(e: Doc, events: Sequence[Doc], ids: Mapping[str, int]) -> int | None:
    parent = e.get("parent_id")
    i = ids.get(parent) if isinstance(parent, str) else None
    return i if i is not None and events[i].get("type") == "tool_call" else None


def world_document(t: Mapping[str, Any], states: Mapping[str, Mapping[str, Any]] | None = None) -> Doc | None:
    """``attempt-<n>.world.json`` (``evals/world/v1``): every ``world_change`` and ``world_fault`` of the attempt, per
    world, plus ``before`` / ``after`` for the worlds the case declares (``states``: name to ``{initial, final}``,
    ``final`` None when the changes do not apply). None when there is no world."""
    events = _events(t)
    ids: dict[str, int] = {}
    for i, e in enumerate(events):
        if isinstance(e.get("id"), str):
            ids.setdefault(e["id"], i)
    worlds: dict[str, Doc] = {}
    for i, e in enumerate(events):
        kind = e.get("type")
        if kind not in ("world_change", "world_fault") or not isinstance(e.get("world"), str):
            continue
        w = worlds.setdefault(e["world"], {"changes": []})
        call = _tool_call_of(e, events, ids)
        link = {} if call is None else {"tool_call": call}
        if kind == "world_fault":
            err = as_doc(e.get("error"))
            fault: Doc = {
                "event": i,
                "tool_name": e["tool_name"] if isinstance(e.get("tool_name"), str) else "",
                **link,
                "error": {"type": str(err.get("type")), "message": str(err.get("message"))}
                if err is not None
                else {"type": "Error", "message": ""},
            }
            w.setdefault("faults", []).append(fault)
            continue
        for c in docs_of(e.get("changes")):
            if not isinstance(c.get("op"), str) or not isinstance(c.get("path"), str):
                continue
            change: Doc = {"op": c["op"], "path": c["path"], "event": i, **link}
            for k in ("before", "after"):
                if k in c:
                    change[k] = c[k]
            w["changes"].append(change)
    for name, st in (states or {}).items():
        w = worlds.setdefault(name, {"changes": []})
        w["before"] = st.get("initial")
        if st.get("final") is not None:
            w["after"] = st["final"]
    return {"$schema": RESULTS_SCHEMAS["world"], "worlds": worlds} if worlds else None


def case_invariants(c: Mapping[str, Any]) -> list[Doc] | None:
    """The case's invariants after loading (``{ file }`` references resolved), or None."""
    expect = as_doc(c.get("expect"))
    raw: object = expect.get("invariants") if expect is not None else None
    items = docs_of(raw)
    if items and len(items) == len(cast("list[object]", raw)) and all(isinstance(x.get("name"), str) for x in items):
        return items
    return None


def invariants_document(invariants: Sequence[Mapping[str, Any]], t: Mapping[str, Any]) -> Doc:
    """``attempt-<n>.invariants.json`` (``evals/invariants/v1``): every invariant, in declaration order."""
    events = _events(t)
    assertions = assert_invariants(list(invariants), t)
    violations = find_violations(list(invariants), t)
    results: list[Doc] = []
    for i, inv in enumerate(invariants):
        found: list[Doc] = []
        for v in violations:
            if v.invariant != inv["name"]:
                continue
            out: Doc = {"event": v.index, "message": v.message}
            e = events[v.index] if v.index < len(events) else {}
            for k in ("turn", "step"):
                if isinstance(e.get(k), int) and not isinstance(e.get(k), bool):
                    out[k] = e[k]
            found.append(out)
        a = assertions[i] if i < len(assertions) else None
        results.append(
            {
                "name": inv["name"],
                "passed": a["passed"] if a is not None else False,
                "message": a["message"] if a is not None else "",
                "violations": found,
            }
        )
    return {"$schema": RESULTS_SCHEMAS["invariants"], "results": results}
