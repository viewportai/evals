"""The pytest plugin (``pytest11`` entry point ``viewport_evals``). Never imported by ``viewportai.evals``.

- YAML cases (the config's ``cases`` globs, default ``evals/**/*.yaml``) are collected as tests, one per case, with
  their tags as markers: ``pytest -m golden``. Only Viewport case files are collected (a ``$schema`` naming the case
  schema, or a top-level ``input`` or ``cases``); other YAML under those globs is left alone, and a near miss warns.
  ``collect = false`` in config turns YAML collection off (run those cases with the CLI or ``run_cases``), and
  ``collect = ["glob", ...]`` collects only the files those globs match.
- Every test gets its own fixture file (``<test dir>/__fixtures__/<file stem>/<test name>.fixture.json``), so
  ``with trace() as t:`` inside a test records once and replays after, and the ``trajectory`` fixture yields a Trace
  around the whole test.
- ``async def`` tests run without an async plugin. ``@pytest.mark.viewport(runs=5, pass_threshold=0.8)`` repeats
  a test and passes it when enough runs pass.
- YAML case runs stream into the results directory the viewer reads (``viewport-evals ui``): on locally, off
  under ``CI`` unless ``--viewport-results``; ``--no-viewport-results`` turns it off.
- Options: ``--viewport-mode``, ``--rerecord``, ``--viewport-accept``, ``--viewport-report name=path``,
  ``--viewport-results``, ``--no-viewport-results``.
"""

from __future__ import annotations

import asyncio
import inspect
import math
import os
import time
from collections.abc import Callable, Generator, Iterator
from pathlib import Path
from typing import Any, cast

import pytest

from ._accept import accept_placeholders
from ._case.files import case_documents, find_case_files
from ._case.load import LoadedCase, parse_case_file
from ._config import MODES, EvalsConfig, Mode, load_config
from ._generated import VERSION
from ._paths import posix_relative, show_path, to_posix
from ._run.runner import STATUSES, Report, RunOptions, Verdict, arun_case, default_mode, is_ci
from ._trace import Trace, slug, trace, trace_fixture
from .clock import SimulatedClock, simulated_clock
from .reporters import RunStartInfo, combine_reporters, reporter_for, verdict_lines
from .results import ResultsReporter, results_enabled, results_reporter

_STATE = pytest.StashKey["_State"]()


class _State:
    def __init__(self, config: pytest.Config) -> None:
        self.pytest_config = config
        self._evals: EvalsConfig | None = None
        self._case_files: set[Path] | None = None
        self.verdicts: list[Verdict] = []
        self.cases: list[LoadedCase] = []
        self.started = time.perf_counter()
        self.results: ResultsReporter | None = None

    @property
    def evals(self) -> EvalsConfig:
        if self._evals is None:
            self._evals = load_config(cwd=str(self.pytest_config.rootpath))
        return self._evals

    @property
    def mode(self) -> Mode:
        opt = self.pytest_config.getoption("viewport_mode")
        if self.pytest_config.getoption("viewport_rerecord"):
            return "record"
        if opt:
            return cast("Mode", opt)
        return self.evals.mode or default_mode()

    def is_case_file(self, path: Path) -> bool:
        if self._case_files is None:
            ev = self.evals
            # `collect = false` turns YAML collection off; a list of globs narrows it.
            globs = ev.cases if ev.collect is True else ev.collect or []
            self._case_files = set(find_case_files(globs, cwd=ev.root_dir)) if globs else set()
        return path.resolve() in self._case_files


def _state(config: pytest.Config) -> _State:
    return config.stash[_STATE]


def pytest_addoption(parser: pytest.Parser) -> None:
    g = parser.getgroup("viewport-evals", "Viewport Evals")
    g.addoption(
        "--viewport-mode",
        dest="viewport_mode",
        choices=MODES,
        help="auto (local default), replay (CI), record, rescore, live",
    )
    g.addoption("--rerecord", dest="viewport_rerecord", action="store_true", help="same as --viewport-mode record")
    g.addoption(
        "--viewport-accept", dest="viewport_accept", action="store_true", help="fill ~ placeholders in YAML cases"
    )
    g.addoption(
        "--viewport-report",
        dest="viewport_report",
        action="append",
        default=[],
        help="json=path, junit=path, markdown=path",
    )
    g.addoption(
        "--viewport-results",
        dest="viewport_results",
        action="store_const",
        const=True,
        default=None,
        help="write the results directory the viewer reads (default: on, off under CI)",
    )
    g.addoption(
        "--no-viewport-results",
        dest="viewport_results",
        action="store_const",
        const=False,
        help="do not write the results directory",
    )


def pytest_configure(config: pytest.Config) -> None:
    config.stash[_STATE] = _State(config)
    config.addinivalue_line(
        "markers", "viewport(runs, pass_threshold, min_passes): repeat a test; pass on enough passes"
    )
    mode = config.getoption("viewport_mode")
    if mode:
        os.environ["VIEWPORT_EVALS_MODE"] = "record" if config.getoption("viewport_rerecord") else mode
    elif config.getoption("viewport_rerecord"):
        os.environ["VIEWPORT_EVALS_MODE"] = "record"


# ---------------------------------------------------------------- YAML cases


def pytest_collect_file(file_path: Path, parent: pytest.Collector) -> pytest.Collector | None:
    if file_path.suffix not in (".yaml", ".yml"):
        return None
    if not _state(parent.config).is_case_file(file_path):
        return None
    rel = posix_relative(parent.config.rootpath, file_path) or to_posix(file_path)
    if not case_documents([(rel, file_path.read_text(encoding="utf-8"))]):
        return None  # another tool's YAML under evals/, not a Viewport case file (a near miss warns)
    return CaseFile.from_parent(parent, path=file_path)  # pyright: ignore[reportUnknownMemberType]


class CaseFailure(Exception):
    def __init__(self, verdict: Verdict) -> None:
        super().__init__(verdict["id"])
        self.verdict = verdict


class CaseFile(pytest.File):
    def collect(self) -> Iterator[pytest.Item]:
        rel = posix_relative(self.config.rootpath, self.path) or to_posix(self.path)
        for lc in parse_case_file(self.path.read_text(encoding="utf-8"), rel):
            item: CaseItem = CaseItem.from_parent(self, name=lc.case["id"], loaded=lc)  # pyright: ignore[reportUnknownMemberType]
            tags: list[str] = lc.case.get("tags") or []
            for tag in tags:
                self.config.addinivalue_line("markers", f"{tag}: Viewport Evals case tag")
                item.add_marker(tag)
            yield item


class CaseItem(pytest.Item):
    def __init__(self, *, loaded: LoadedCase, **kwargs: Any) -> None:
        super().__init__(**kwargs)  # pyright: ignore[reportUnknownMemberType]
        self.loaded = loaded

    def runtest(self) -> None:
        st = _state(self.config)
        lc = LoadedCase(self.loaded.case, str(self.path), self.loaded.index)
        results = st.results
        if results is not None:
            results.case_start(lc)
        v = asyncio.run(arun_case(lc, RunOptions(config=st.evals, mode=st.mode, ci=is_ci(), observer=results)))
        if results is not None:
            results.on_case_done(v)
        st.verdicts.append({**v, "file": self.loaded.file})
        st.cases.append(lc)
        status = v["status"]
        if status == "skip":
            pytest.skip(v.get("reason") or "skipped")
        if status == "xfail":
            pytest.xfail(v.get("reason") or "expected failure")
        if status in ("fail", "error", "xpass"):
            raise CaseFailure(v)

    def repr_failure(self, excinfo: pytest.ExceptionInfo[BaseException], style: Any = None) -> str:
        if isinstance(excinfo.value, CaseFailure):
            return "\n".join(verdict_lines(excinfo.value.verdict))
        return str(excinfo.value)

    def reportinfo(self) -> tuple[Path, int | None, str]:
        return self.path, None, f"{self.loaded.file}::{self.name}"


# ---------------------------------------------------------------- tests in code


def _fixture_path(item: pytest.Item) -> tuple[str, str]:
    name = slug(item.name)
    path = Path(item.path).parent / "__fixtures__" / Path(item.path).stem / f"{name}.fixture.json"
    return to_posix(path), name


@pytest.hookimpl(wrapper=True)
def pytest_runtest_call(item: pytest.Item) -> Generator[None, object, object]:
    if isinstance(item, CaseItem):
        return (yield)
    path, name = _fixture_path(item)
    with trace_fixture(path, name):
        return (yield)


@pytest.fixture
def trajectory(request: pytest.FixtureRequest) -> Iterator[Trace]:
    """A Trace around the whole test: everything the test's agent does is captured. Assert on it in the test."""
    path, name = _fixture_path(request.node)
    with trace_fixture(path, name), trace() as t:
        yield t


@pytest.fixture
def clock() -> SimulatedClock:
    """A simulated clock starting at 2026-01-01T00:00:00Z. Pass it to ``trace(clock=clock)``; move it with
    ``await clock.advance("2d")``, or let the trace auto-advance."""
    return simulated_clock()


def _async_plugin_active(item: pytest.Function) -> bool:
    """True when another plugin will drive this async test: it carries an asyncio/anyio/trio marker, or
    pytest-asyncio runs in auto mode."""
    if any(item.get_closest_marker(m) is not None for m in ("asyncio", "anyio", "trio")):
        return True
    config = item.config
    if config.pluginmanager.hasplugin("asyncio"):
        try:
            return str(config.getini("asyncio_mode")) == "auto"
        except ValueError:
            return False
    return False


def _call(fn: Callable[..., Any], kwargs: dict[str, Any]) -> None:
    if inspect.iscoroutinefunction(fn):
        asyncio.run(fn(**kwargs))
    else:
        fn(**kwargs)


@pytest.hookimpl(tryfirst=True)
def pytest_pyfunc_call(pyfuncitem: pytest.Function) -> bool | None:
    marker = pyfuncitem.get_closest_marker("viewport")
    is_async = inspect.iscoroutinefunction(pyfuncitem.obj)
    if marker is None and (not is_async or _async_plugin_active(pyfuncitem)):
        return None
    if is_async and _async_plugin_active(pyfuncitem) and marker is not None:
        return None  # the async plugin drives it; repetition needs a sync or plugin-free async test
    argnames = pyfuncitem._fixtureinfo.argnames  # pyright: ignore[reportPrivateUsage]
    kwargs = {a: pyfuncitem.funcargs[a] for a in argnames}
    if marker is None:
        _call(pyfuncitem.obj, kwargs)
        return True
    runs = int(marker.kwargs.get("runs", 1))
    if "min_passes" in marker.kwargs:
        required = int(marker.kwargs["min_passes"])
    else:
        required = max(1, math.ceil(float(marker.kwargs.get("pass_threshold", 1)) * runs - 1e-9))
    passes = 0
    failures: list[str] = []
    for i in range(runs):
        try:
            _call(pyfuncitem.obj, kwargs)
            passes += 1
        except AssertionError as err:
            failures.append(f"run {i + 1}: {err}".strip())
        if passes >= required or passes + (runs - i - 1) < required:
            break
    if passes < required:
        pytest.fail(f"{passes}/{runs} passed (need {required})\n" + "\n".join(failures), pytrace=False)
    return True


# ---------------------------------------------------------------- reports


def pytest_collection_finish(session: pytest.Session) -> None:
    """Start a results run when YAML cases were collected and the results directory is on."""
    st = _state(session.config)
    count = sum(1 for item in session.items if isinstance(item, CaseItem))
    if count == 0 or not results_enabled(session.config.getoption("viewport_results")):
        return
    root = str(session.config.rootpath)
    st.results = results_reporter(st.evals.results_dir, cwd=root, config_path=st.evals.path)
    st.results.on_run_start(RunStartInfo(st.mode, count, is_ci()))


def pytest_sessionfinish(session: pytest.Session) -> None:
    st = _state(session.config)
    specs: list[str] = session.config.getoption("viewport_report") or []
    if session.config.getoption("viewport_accept") and st.verdicts:
        tw = session.config.get_terminal_writer()
        for r in accept_placeholders(st.cases, st.verdicts, prices=st.evals.prices, headroom=st.evals.accept_headroom):
            tw.line()
            tw.line(f"{show_path(r.file, session.config.rootpath)}: accepted {', '.join(r.filled)}")
    if (not specs and st.results is None) or not st.verdicts:
        if st.results is not None:
            st.results.writer.interrupt()
        return
    counts = dict.fromkeys(STATUSES, 0)
    for v in st.verdicts:
        counts[v["status"]] += 1
    report: Report = {
        "$schema": "https://getviewport.com/schemas/evals/report/v1.json",
        "tool": {"package": "viewport-evals", "version": VERSION, "language": "python"},
        "mode": st.mode,
        "counts": counts,
        "ok": counts["fail"] == 0 and counts["error"] == 0 and counts["xpass"] == 0,
        "recorded": sum(1 for v in st.verdicts for r in v["runs"] if r["recorded"]),
        "verdicts": st.verdicts,
        "duration_ms": round((time.perf_counter() - st.started) * 1000),
    }
    if st.results is not None:
        st.results.on_run_end(report)
    if specs:
        combine_reporters([reporter_for(s) for s in specs]).on_run_end(report)
