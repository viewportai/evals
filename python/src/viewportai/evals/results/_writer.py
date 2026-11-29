"""``ResultsWriter``: writes one run into the results directory while it happens.

1. ``start``: ``<run>/run.json`` with status ``running``, an empty case index, the run added to the runs index.
2. ``case_start``, ``attempt_start``, ``event``: the case index shows the case as running; each attempt's trajectory
   streams to ``attempt-<n>.trajectory.jsonl`` (header line, then whole event lines; a retry truncates it).
3. ``case_done``: every attempt file is rewritten whole from the final trajectory (temp plus rename), then ``world``
   and ``invariants`` files when there is data, the attempt index, ``verdict.json``, and the case index.
4. ``end`` (or ``interrupt``): ``report.json``, the final ``run.json``, the case index, the runs index.

Writing never fails a run: the first I/O error is reported once through ``warn`` and the writer stops. Everything a
repeat writes is the same file again (at-least-once safe, DESIGN 20.12). Thread-safe: agents with ``timeout_ms`` run
in a worker thread and emit from there.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import subprocess
import threading
import time
import warnings
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TextIO

from viewportai.core import iso_timestamp, new_id, stable_json

from .._fixture import assert_contained
from .._generated import VERSION
from ..reporters import BaseReporter, RunStartInfo, format_json_report
from ._documents import (
    Doc,
    as_doc,
    case_invariants,
    display_path,
    document_text,
    invariants_document,
    trajectory_text,
    verdict_document,
    world_document,
)
from ._fs import write_atomic
from ._indexes import AttemptEntry, CaseEntry, attempts_index, cases_index, empty_counts, upsert_run
from ._layout import INDEX_FILE, RESULTS_SCHEMAS, attempt_file, case_dir_name

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from .._case.load import LoadedCase
    from .._run.runner import Report, Verdict

CASES_INTERVAL_S = 0.25
"""The case index changes with every case; big suites rewrite it at most this often."""


@dataclass(slots=True)
class _Attempt(AttemptEntry):
    stream: TextIO | None = None
    states: Mapping[str, Mapping[str, Any]] | None = None


@dataclass(slots=True)
class _Case(CaseEntry):
    key: str = ""
    invariants: list[Doc] | None = None
    attempts: dict[int, _Attempt] = field(default_factory=dict[int, _Attempt])


def _key(file: str | None, case_id: str) -> str:
    return f"{file or ''}\0{case_id}"


def _git(cwd: str) -> Doc | None:
    def run(*args: str) -> str:
        return subprocess.run(  # noqa: S603 - fixed argv, no shell
            ["git", *args],  # noqa: S607 - git from PATH, like any developer tool
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout.strip()

    try:
        out: Doc = {"sha": run("rev-parse", "HEAD")}
    except (OSError, subprocess.SubprocessError):
        return None
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        out["branch"] = run("symbolic-ref", "--short", "-q", "HEAD")
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        out["dirty"] = run("status", "--porcelain", "--untracked-files=no") != ""
    return out


class ResultsWriter:
    """Streams one run into ``directory``. ``cwd``: case files and the config file are shown relative to it, and git
    runs there. ``config_path``: its sha256 goes into ``run.json``. ``warn`` reports the first write failure."""

    def __init__(
        self,
        directory: str,
        *,
        cwd: str | None = None,
        config_path: str | None = None,
        tenant: str | None = None,
        git: bool = True,
        run_id: str | None = None,
        warn: Callable[[str], None] | None = None,
    ) -> None:
        self._cwd = cwd or os.getcwd()
        self.dir = os.path.abspath(os.path.join(self._cwd, directory))
        self.run_id = run_id or new_id("evr")
        self.run_dir = os.path.join(self.dir, self.run_id)
        self._config_path = config_path
        self._tenant = tenant
        self._git = git
        self._warn = warn
        self._lock = threading.RLock()
        self._cases: dict[str, _Case] = {}
        self._dirs: set[str] = set()
        self._run: Doc | None = None
        self._started = 0.0
        self._ended = False
        self._failed = False
        self._cases_dirty = False
        self._cases_written_at = 0.0
        self._cases_timer: threading.Timer | None = None

    @property
    def ok(self) -> bool:
        """False after the first write failure."""
        return not self._failed

    def _guard(self, fn: Callable[[], None]) -> None:
        with self._lock:
            if self._failed:
                return
            try:
                fn()
            except Exception as err:
                self._failed = True
                self._close_all()
                message = f"viewport-evals: results not written to {self.dir} ({err}); the run continues"
                if self._warn is not None:
                    self._warn(message)
                else:
                    warnings.warn(message, RuntimeWarning, stacklevel=3)

    # ---------------------------------------------------------------- run

    def _contain(self) -> None:
        """Refuse a results directory inside the project that a symlinked directory (a committed ``.viewport -> ~``)
        sends outside it, as the fixture store does. A results directory configured outside the project is written as
        given."""
        assert_contained(os.path.join(self.run_dir, "run.json"), self._cwd)

    def start(self, info: RunStartInfo) -> None:
        def go() -> None:
            self._contain()
            self._started = time.time()
            run: Doc = {
                "$schema": RESULTS_SCHEMAS["run"],
                "id": self.run_id,
                "status": "running",
                "started_at": iso_timestamp(self._started * 1000),
                "mode": info.mode,
                "ci": info.ci,
                "tool": {"package": "viewport-evals", "version": VERSION, "language": "python"},
                "cases": info.cases,
                "counts": empty_counts(),
                "cases_index": INDEX_FILE,
            }
            if self._git:
                g = _git(self._cwd)
                if g is not None:
                    run["git"] = g
            if self._config_path is not None:
                path = os.path.join(self._cwd, self._config_path)
                with open(path, "rb") as f:
                    digest = hashlib.sha256(f.read()).hexdigest()
                run["config"] = {"file": display_path(os.path.relpath(path, self._cwd)), "sha256": digest}
            if self._tenant is not None:
                run["tenant"] = self._tenant
            self._run = run
            os.makedirs(self.run_dir, exist_ok=True)
            # Again after makedirs, in case a link appeared while the directories were created.
            self._contain()
            write_atomic(os.path.join(self.run_dir, "run.json"), document_text(run))
            self._write_cases()
            upsert_run(self.dir, run)

        self._guard(go)

    # ---------------------------------------------------------------- cases

    def _state(self, file: str | None, case_id: str) -> _Case:
        key = _key(file, case_id)
        s = self._cases.get(key)
        if s is None:
            name = case_dir_name(case_id)
            i = 2
            while name in self._dirs:
                name = f"{case_dir_name(case_id)}-{i}"
                i += 1
            self._dirs.add(name)
            s = _Case(case_id, name, "running", key=key)
            if file is not None:
                s.file = display_path(file, self._cwd)
            self._cases[key] = s
        return s

    def _case_dir(self, s: _Case) -> str:
        return os.path.join(self.run_dir, "cases", s.dir)

    def case_start(self, c: LoadedCase) -> None:
        def go() -> None:
            s = self._state(c.file, c.case["id"])
            s.invariants = case_invariants(c.case)
            s.tags = list(c.case.get("tags") or [])
            self._write_attempts(s)
            self._schedule_cases()

        self._guard(go)

    def attempt_start(self, c: LoadedCase, attempt: int, header: Mapping[str, Any]) -> None:
        def go() -> None:
            s = self._state(c.file, c.case["id"])
            a = s.attempts.get(attempt) or _Attempt(attempt, "running")
            if a.stream is not None:
                a.stream.close()
            a.status = "running"
            self._contain()
            os.makedirs(self._case_dir(s), exist_ok=True)
            path = os.path.join(self._case_dir(s), attempt_file(attempt, "trajectory"))
            a.stream = open(path, "w", encoding="utf-8", newline="")  # noqa: SIM115 - closed at case_done
            a.stream.write(stable_json(dict(header)) + "\n")
            a.stream.flush()
            fresh = attempt not in s.attempts
            s.attempts[attempt] = a
            if fresh:
                self._write_attempts(s)

        self._guard(go)

    def event(self, c: LoadedCase, attempt: int, event: Mapping[str, Any]) -> None:
        def go() -> None:
            s = self._cases.get(_key(c.file, c.case["id"]))
            a = s.attempts.get(attempt) if s is not None else None
            if a is None or a.stream is None:
                return
            try:
                line = stable_json(dict(event)) + "\n"
            except Exception:
                return
            a.stream.write(line)
            a.stream.flush()
            self._flush_cases_if_due()

        self._guard(go)

    def worlds(self, c: LoadedCase, attempt: int, states: Mapping[str, Mapping[str, Any]]) -> None:
        """The declared worlds' states for an attempt (the runner reports them after evaluating it)."""

        def go() -> None:
            s = self._state(c.file, c.case["id"])
            a = s.attempts.get(attempt) or _Attempt(attempt, "running")
            a.states = states
            s.attempts[attempt] = a

        self._guard(go)

    def case_done(self, v: Verdict, c: LoadedCase | None = None) -> None:
        """Write a finished case. ``c`` gives the case's invariants when ``case_start`` was not called."""

        def go() -> None:
            s = self._state(v.get("file"), v["id"])
            if c is not None and s.invariants is None:
                s.invariants = case_invariants(c.case)
            folder = self._case_dir(s)
            runs: list[dict[str, Any]] = v["runs"]
            for i, r in enumerate(runs):
                n = i + 1
                a = s.attempts.get(n) or _Attempt(n, "running")
                if a.stream is not None:
                    a.stream.close()
                    a.stream = None
                a.status = "passed" if r["passed"] else "failed"
                a.retries = r.get("retries")
                t = as_doc(r.get("trajectory"))
                if t is not None:
                    lat = t.get("latency_ms")
                    if isinstance(lat, int | float):
                        a.latency_ms = lat
                    write_atomic(os.path.join(folder, attempt_file(n, "trajectory")), trajectory_text(t))
                    world = world_document(t, a.states)
                    if world is not None:
                        write_atomic(os.path.join(folder, attempt_file(n, "world")), document_text(world))
                    a.world = world is not None
                    if s.invariants is not None:
                        doc = invariants_document(s.invariants, t)
                        write_atomic(os.path.join(folder, attempt_file(n, "invariants")), document_text(doc))
                        a.invariants = True
                s.attempts[n] = a
            for a in s.attempts.values():
                if a.n <= len(runs):
                    continue
                if a.stream is not None:
                    a.stream.close()
                    a.stream = None
                a.status = "incomplete"
            write_atomic(os.path.join(folder, "verdict.json"), document_text(verdict_document(v, self._cwd)))
            self._write_attempts(s)
            s.status = v["status"]
            s.done = True
            s.tags = list(v.get("tags") or [])
            s.passes, s.required, s.total = v["passes"], v["required"], v["total"]
            if v.get("duration_ms") is not None:
                s.duration_ms = v["duration_ms"]
            self._schedule_cases()

        self._guard(go)

    # ---------------------------------------------------------------- end

    def end(self, report: Report) -> None:
        """Finish the run: ``report.json``, the final ``run.json`` and every index."""
        self._finish(report)

    def interrupt(self) -> None:
        """The process is stopping before the run ended: mark the run and its unfinished cases. No-op after ``end``."""
        self._finish(None)

    def _finish(self, report: Report | None) -> None:
        with self._lock:
            if self._ended or self._run is None:
                return
            self._ended = True

        def go() -> None:
            self._close_all()
            run = self._run
            assert run is not None
            ended = time.time()
            run["ended_at"] = iso_timestamp(ended * 1000)
            run["duration_ms"] = max(0, round((ended - self._started) * 1000))
            if report is not None:
                write_atomic(os.path.join(self.run_dir, "report.json"), format_json_report(report))
                run["report"] = "report.json"
                run["status"] = "passed" if report["ok"] else "failed"
                run["counts"] = report["counts"]
                run["ok"] = report["ok"]
                run["recorded"] = report["recorded"]
                order = {_key(v.get("file"), v["id"]): i for i, v in enumerate(report["verdicts"])}
                ordered = sorted(self._cases.values(), key=lambda s: order.get(s.key, len(order)))
                self._cases = {s.key: s for s in ordered}
            else:
                run["status"] = "interrupted"
                counts = empty_counts()
                for s in self._cases.values():
                    if s.done:
                        counts[s.status] = counts.get(s.status, 0) + 1
                        continue
                    s.status = "incomplete"
                    for a in s.attempts.values():
                        if a.status == "running":
                            a.status = "incomplete"
                    self._write_attempts(s)
                run["counts"] = counts
            write_atomic(os.path.join(self.run_dir, "run.json"), document_text(run))
            self._write_cases()
            upsert_run(self.dir, run)

        self._guard(go)

    # ---------------------------------------------------------------- indexes

    def _close_all(self) -> None:
        if self._cases_timer is not None:
            self._cases_timer.cancel()
            self._cases_timer = None
        for s in self._cases.values():
            for a in s.attempts.values():
                if a.stream is not None:
                    with contextlib.suppress(OSError):
                        a.stream.close()
                    a.stream = None

    def _write_attempts(self, s: _Case) -> None:
        entries = [
            AttemptEntry(a.n, a.status, a.retries, a.latency_ms, a.world, a.invariants, a.diff)
            for a in s.attempts.values()
        ]
        write_atomic(
            os.path.join(self._case_dir(s), INDEX_FILE), document_text(attempts_index(self.run_id, s.id, entries))
        )

    def _write_cases(self) -> None:
        if self._cases_timer is not None:
            self._cases_timer.cancel()
            self._cases_timer = None
        self._cases_dirty = False
        self._cases_written_at = time.perf_counter()
        write_atomic(
            os.path.join(self.run_dir, INDEX_FILE), document_text(cases_index(self.run_id, list(self._cases.values())))
        )

    def _schedule_cases(self) -> None:
        self._cases_dirty = True
        self._flush_cases_if_due()
        if self._cases_dirty and self._cases_timer is None:
            timer = threading.Timer(CASES_INTERVAL_S, self._timed_flush)
            timer.daemon = True
            self._cases_timer = timer
            timer.start()

    def _timed_flush(self) -> None:
        def go() -> None:
            self._cases_timer = None
            if self._cases_dirty:
                self._write_cases()

        self._guard(go)

    def _flush_cases_if_due(self) -> None:
        if self._cases_dirty and time.perf_counter() - self._cases_written_at >= CASES_INTERVAL_S:
            self._write_cases()


class ResultsReporter(BaseReporter):
    """A ``ResultsWriter`` behind the reporter interface, plus the live hooks (``RunObserver``) the runner streams to.
    Pass it as ``observer=`` and its ``case_start`` as ``on_case_start=``."""

    name = "results"

    def __init__(self, writer: ResultsWriter) -> None:
        self.writer = writer

    def on_run_start(self, info: RunStartInfo) -> None:
        self.writer.start(info)

    def on_case_done(self, verdict: Verdict) -> None:
        self.writer.case_done(verdict)

    def on_run_end(self, report: Report) -> None:
        self.writer.end(report)

    def case_start(self, c: LoadedCase) -> None:
        self.writer.case_start(c)

    def attempt_start(self, c: LoadedCase, attempt: int, header: Mapping[str, Any]) -> None:
        self.writer.attempt_start(c, attempt, header)

    def event(self, c: LoadedCase, attempt: int, event: Mapping[str, Any]) -> None:
        self.writer.event(c, attempt, event)

    def worlds(self, c: LoadedCase, attempt: int, states: Mapping[str, Mapping[str, Any]]) -> None:
        self.writer.worlds(c, attempt, states)


def results_reporter(directory: str, **options: Any) -> ResultsReporter:
    """Stream a run into the results directory the viewer reads (``viewport-evals ui``, Console). Options are
    ``ResultsWriter``'s."""
    return ResultsReporter(ResultsWriter(directory, **options))


def results_enabled(flag: bool | None, env: Mapping[str, str] | None = None) -> bool:
    """Whether a run writes the results directory: an explicit flag (``--results`` / ``--no-results``) wins, else on
    locally and off under ``CI`` (a CI job that wants the viewer passes ``--results`` and uploads the dir)."""
    if flag is not None:
        return flag
    from .._run.runner import is_ci  # noqa: PLC0415 - the runner imports the results writer

    return not is_ci(env)
