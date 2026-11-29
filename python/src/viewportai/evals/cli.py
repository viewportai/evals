"""The ``viewport-evals`` command line, on the native Python runner. Same commands, flags, output and exit codes as
the TypeScript CLI: 0 all passed (or skipped/xfailed), 1 any fail, error or xpass, 2 usage or spec errors.

``main(argv)`` runs in process and returns the exit code, so every command is testable without spawning."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import warnings
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, NoReturn, TextIO, cast

from viewportai.core import SpecError, ViewportError, format_issue, format_value, stable_json

from ._accept import accept_placeholders
from ._case.files import CaseFileWarning, load_cases
from ._case.load import LoadedCase
from ._config import MODES, EvalsConfig, Mode, load_config
from ._conformance import emit_lines, run_conformance
from ._diff import format_diff, imported_label, trajectory_diff, unchanged
from ._fixture import (
    FIXTURE_SCHEMA_URL,
    FileFixtureStore,
    assert_contained,
    file_fixture_store,
    fixture_path_for,
    new_fixture,
    parse_fixture,
)
from ._generated import SCHEMAS, VERSION
from ._import import ImportedTrace, import_traces, parse_source, parse_traces, prompt_of, sample_traces
from ._messages import usd
from ._paths import replace_with_retry, show_path
from ._pricing import PriceTable, call_cost, trajectory_cost
from ._run.mode import resolve_mode
from ._run.runner import RunOptions, arun_cases, default_mode, imported_of, is_ci
from ._trajectory import latency_ms, model_calls, token_totals, tool_names
from ._yaml_write import comment_text, double_quoted
from .reporters import Reporter, pretty_reporter, reporter_for, stats_line
from .results import ResultsReporter, results_enabled, results_reporter
from .results._cli import UsageError as ResultsUsageError
from .results._cli import results_command, ui_command

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

    from ._run.runner import Verdict

EXIT_OK, EXIT_FAILED, EXIT_USAGE = 0, 1, 2

HELP = f"""viewport-evals {VERSION}: trajectory tests for AI agents

Usage: viewport-evals <command> [options]

Commands:
  run [globs...]       run cases (records what is missing locally, replays everything in CI)
  validate [globs...]  check case files without running them
  show <fixture>       print a recorded run as a tree
  schema [name]        print a JSON Schema (case, verdict, run, world, ...); --project for your agents and plugins
  init                 create a config, an example case and a CI workflow
  import <source>      turn production traces into tests (langfuse:<id>, langsmith:<id>, braintrust:<id>, a file)
  diff <a> <b>         compare two runs: tool steps, arguments, output, cost and latency
  migrate [globs...]   upgrade pre-v1 cases and fixtures
  ui [dir]             serve the results directory to the viewer on 127.0.0.1:7073
  results reindex      rebuild the results directory's indexes

Run `viewport-evals <command> --help` for options. Docs: https://docs.getviewport.com/evals
"""


class UsageError(Exception):
    """A command-line mistake: printed with usage hints, exit code 2."""


@dataclass(slots=True)
class CliIo:
    """What the CLI touches outside itself, injectable for tests."""

    stdout: TextIO = field(default_factory=lambda: sys.stdout)
    stderr: TextIO = field(default_factory=lambda: sys.stderr)
    cwd: str = field(default_factory=os.getcwd)
    env: Mapping[str, str] = field(default_factory=lambda: dict(os.environ))
    now: Callable[[], datetime] = field(default_factory=lambda: lambda: datetime.now(UTC))
    watch_rounds: int | None = None
    """Stop ``--watch`` after this many re-runs (tests). None: until interrupted."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def _parser(prog: str, usage: str) -> _Parser:
    return _Parser(prog=f"viewport-evals {prog}", usage=usage, add_help=False)


def _help(p: _Parser) -> None:
    p.add_argument("-h", "--help", action="store_true")


def _load(io: CliIo, config: str | None) -> EvalsConfig:
    cwd = str(Path(io.cwd, config).parent) if config else io.cwd
    return load_config(cwd=cwd, env=io.env)


def _cases(positionals: Sequence[str], cfg: EvalsConfig, io: CliIo) -> list[LoadedCase]:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", CaseFileWarning)
        loaded = load_cases(list(positionals), cwd=io.cwd) if positionals else load_cases(cfg.cases, cwd=cfg.root_dir)
    for w in caught:
        if issubclass(w.category, CaseFileWarning):
            io.stderr.write(f"warning: {w.message}\n")
        else:
            warnings.warn_explicit(w.message, w.category, w.filename, w.lineno)
    return loaded


# ---------------------------------------------------------------- run

RUN_HELP = """Usage: viewport-evals run [globs...] [options]

Run YAML cases (default: the config's `cases`, else evals/**/*.yaml).

Options:
  --mode <mode>          auto (local default), replay (CI default), record, rescore, live
  --rerecord             same as --mode record
  --tag <tag>            only cases with this tag (repeatable)
  --exclude-tag <tag>    skip cases with this tag (repeatable)
  --grep <pattern>       only cases whose id or description matches (regex)
  --reporter <name[=path]>  pretty, json, junit, markdown, github, or a score exporter: langfuse, braintrust,
                         langsmith, phoenix, otel (repeatable; keys from each platform's environment variables)
  --strict-export        fail the run when a score export fails (default: warn and keep the verdicts)
  --concurrency <n>      cases in parallel (default 4)
  --model <a,b,...>      run every case once per model (CaseInput.model) and print a side-by-side table
                         (repeatable; default: the config's `models`)
  --repeat <n>           re-run each failed case n times: flaky (some re-run passed) or regressed (none did);
                         flaky failures do not fail the run
  --accept               fill ~ placeholders in expect from this run's recordings
  --watch                re-run when cases, fixtures or code change
  --bail                 stop starting cases after the first failure
  --results              write the results directory the viewer reads (default: on, off under CI)
  --no-results           do not write it
  --tenant <id>          record the run under this tenant
  --config <path>        pyproject.toml with [tool.viewport.evals]
"""


def select_cases(
    cases: Sequence[LoadedCase],
    *,
    tags: Sequence[str] | None = None,
    exclude_tags: Sequence[str] | None = None,
    grep: str | None = None,
) -> list[LoadedCase]:
    """Filter loaded cases by tags and a pattern."""
    try:
        rx = re.compile(grep) if grep is not None else None
    except re.error as err:
        raise UsageError(f"--grep: {err}") from err
    out: list[LoadedCase] = []
    for lc in cases:
        c = lc.case
        ctags: list[str] = c.get("tags") or []
        if tags and not any(t in ctags for t in tags):
            continue
        if exclude_tags and any(t in ctags for t in exclude_tags):
            continue
        if rx and not rx.search(c["id"]) and not (c.get("description") and rx.search(c["description"])):
            continue
        out.append(lc)
    return out


def _positive_int(flag: str, value: str | None) -> int | None:
    if value is None:
        return None
    if not value.isdigit() or int(value) < 1:
        raise UsageError(f'--{flag} must be a positive integer, got "{value}"')
    return int(value)


def reporters_for(specs: Sequence[str] | None, io: CliIo, *, strict_export: bool = False) -> list[Reporter]:
    """The requested reporters (default pretty), plus github under GitHub Actions."""

    def resolve(spec: str) -> str:
        name, eq, path = spec.partition("=")
        return f"{name}={Path(io.cwd, path)}" if eq else spec

    out: list[Reporter] = (
        [reporter_for(resolve(s), out=io.stdout, env=io.env, strict_export=strict_export) for s in specs]
        if specs
        else [pretty_reporter(out=io.stdout, env=io.env)]
    )
    if io.env.get("GITHUB_ACTIONS") == "true" and not any(r.name == "github" for r in out):
        out.append(reporter_for("github", out=io.stdout, env=io.env))
    return out


def _mode(ns: argparse.Namespace, cfg: EvalsConfig, io: CliIo) -> Mode:
    flag: Mode | None = None
    if ns.rerecord:
        if ns.mode not in (None, "record"):
            raise UsageError("--rerecord means --mode record; drop one")
        flag = "record"
    elif ns.mode is not None:
        if ns.mode not in MODES:
            raise UsageError(f'--mode must be one of {", ".join(MODES)}, got "{ns.mode}"')
        flag = ns.mode
    env_mode = io.env.get("VIEWPORT_EVALS_MODE")
    resolved = resolve_mode(
        flag=flag,
        env=default_mode(io.env) if env_mode is not None and env_mode.strip() else None,
        config=cfg.mode if cfg.mode_source == "file" else None,
        ci_override=cfg.ci_override,
        ci=is_ci(io.env),
    )
    if resolved.warning is not None:
        io.stderr.write(resolved.warning + "\n")
    return resolved.mode


def model_list(values: Sequence[str]) -> list[str]:
    """``--model a,b --model c`` to ``["a", "b", "c"]``, first occurrence kept."""
    return list(dict.fromkeys(m.strip() for v in values for m in v.split(",") if m.strip()))


def _run_once(ns: argparse.Namespace, io: CliIo) -> int:
    cfg = _load(io, ns.config)
    loaded = _cases(ns.globs, cfg, io)
    cases = select_cases(loaded, tags=ns.tag, exclude_tags=ns.exclude_tag, grep=ns.grep)
    if not cases:
        io.stderr.write(f"no cases matched the filters ({len(loaded)} loaded)\n" if loaded else "no case files found\n")
        return EXIT_USAGE
    mode = _mode(ns, cfg, io)
    ci = is_ci(io.env)
    reporters = reporters_for(ns.reporter, io, strict_export=ns.strict_export)
    results = _results_for(ns, cfg, io)
    if results is not None:
        reporters.append(results)
    failed = False

    def done(v: Verdict) -> None:
        nonlocal failed
        if v["status"] in ("fail", "error"):
            failed = True

    if ns.bail:
        cases = [_Bailable(lc, lambda: failed) for lc in cases]
    opts = RunOptions(
        config=cfg,
        mode=mode,
        ci=ci,
        concurrency=_positive_int("concurrency", ns.concurrency),
        models=model_list(ns.model) if ns.model else None,
        repeat=(_positive_int("repeat", ns.repeat) or 0) if ns.repeat is not None else 0,
        on_case_done=done,
        reporters=reporters,
    )
    report = asyncio.run(arun_cases(cases, opts))
    if results is not None and results.writer.ok and io.stderr.isatty():
        io.stderr.write(f"results: {show_path(results.writer.run_dir, io.cwd)} (open with viewport-evals ui)\n")
    if ns.accept:
        for r in accept_placeholders(cases, report["verdicts"], prices=cfg.prices, headroom=cfg.accept_headroom):
            io.stderr.write(f"{show_path(r.file, io.cwd)}: accepted {', '.join(r.filled)}\n")
    return EXIT_OK if report["ok"] else EXIT_FAILED


def _results_for(ns: argparse.Namespace, cfg: EvalsConfig, io: CliIo) -> ResultsReporter | None:
    """The results reporter for this run, unless ``--no-results`` or CI (without ``--results``) turns it off."""
    if ns.results and ns.no_results:
        raise UsageError("--results and --no-results contradict; drop one")
    flag = True if ns.results else False if ns.no_results else None
    if not results_enabled(flag, io.env):
        return None

    def warn(message: str) -> None:
        io.stderr.write(f"{message}\n")

    return results_reporter(cfg.results_dir, cwd=io.cwd, config_path=cfg.path, tenant=ns.tenant, warn=warn)


class _Bailable(LoadedCase):
    """After ``--bail`` trips, cases that have not started are skipped."""

    __slots__ = ("_tripped",)

    def __init__(self, lc: LoadedCase, tripped: Callable[[], bool]) -> None:
        object.__setattr__(self, "file", lc.file)
        object.__setattr__(self, "index", lc.index)
        object.__setattr__(self, "case", lc.case)
        object.__setattr__(self, "_tripped", tripped)

    def __getattribute__(self, name: str) -> Any:
        if name == "case" and object.__getattribute__(self, "_tripped")():
            return {**object.__getattribute__(self, "case"), "skip": "--bail: an earlier case failed"}
        return object.__getattribute__(self, name)


_WATCHED = re.compile(r"\.(ya?ml|py|[cm]?[jt]sx?)$")
_IGNORED = {"node_modules", ".git", "dist", ".viewport", "coverage", "__fixtures__", ".venv", "__pycache__"}


def _snapshot(root: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in _IGNORED]
        for f in filenames:
            if _WATCHED.search(f):
                p = os.path.join(dirpath, f)
                try:
                    out[p] = os.stat(p).st_mtime
                except OSError:
                    continue
    return out


def _run_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("run", RUN_HELP)
    _help(p)
    p.add_argument("globs", nargs="*")
    p.add_argument("--mode")
    p.add_argument("--rerecord", action="store_true")
    p.add_argument("--tag", action="append")
    p.add_argument("--exclude-tag", action="append")
    p.add_argument("--grep")
    p.add_argument("--reporter", action="append")
    p.add_argument("--concurrency")
    p.add_argument("--model", action="append")
    p.add_argument("--repeat")
    p.add_argument("--accept", action="store_true")
    p.add_argument("--watch", action="store_true")
    p.add_argument("--bail", action="store_true")
    p.add_argument("--strict-export", action="store_true")
    p.add_argument("--results", action="store_true")
    p.add_argument("--no-results", action="store_true")
    p.add_argument("--tenant")
    p.add_argument("--config")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(RUN_HELP)
        return EXIT_OK
    if not ns.watch:
        return _run_once(ns, io)

    def safely() -> int:
        try:
            return _run_once(ns, io)
        except (ViewportError, UsageError) as err:
            io.stderr.write(f"{err}\n")
            return EXIT_USAGE

    code = safely()
    rounds = 0
    seen = _snapshot(io.cwd)
    try:
        while io.watch_rounds is None or rounds < io.watch_rounds:
            io.stderr.write("\nwatching for changes (ctrl+c to exit)\n")
            while True:
                time.sleep(0.2)
                now = _snapshot(io.cwd)
                if now != seen:
                    seen = now
                    break
            code = safely()
            rounds += 1
    except KeyboardInterrupt:
        pass
    return code


# ---------------------------------------------------------------- validate

VALIDATE_HELP = """Usage: viewport-evals validate [globs...] [--config <path>]

Load and validate case files. Prints every issue as file:line:column path: message. Exits 2 on any issue.
"""


def _validate_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("validate", VALIDATE_HELP)
    _help(p)
    p.add_argument("globs", nargs="*")
    p.add_argument("--config")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(VALIDATE_HELP)
        return EXIT_OK
    cfg = _load(io, ns.config)
    try:
        cases = _cases(ns.globs, cfg, io)
    except SpecError as err:
        for issue in err.issues:
            io.stdout.write(f"{format_issue(issue)}\n")
        n = len(err.issues)
        io.stdout.write(f"{n} issue{'' if n == 1 else 's'}\n")
        return EXIT_USAGE
    # Warnings never fail validation; one policy file referenced twice warns once.
    warned: set[str] = set()
    for w in (w for lc in cases for w in lc.warnings):
        line = f"warning: {format_issue(w)} ({w.code})"
        if line not in warned:
            io.stdout.write(f"{line}\n")
        warned.add(line)
    for lc in cases:
        expect: Mapping[str, Any] = lc.case.get("expect") or {}
        mc = expect.get("model_calls")
        if isinstance(mc, int) and not isinstance(mc, bool) and mc > 0:
            io.stdout.write(
                f"{lc.file} {lc.case['id']}: hint: expect.model_calls: {mc} means exactly {mc} model calls; "
                f"did you mean {{ max: {mc} }}?\n"
            )
    files = len({lc.file for lc in cases})
    io.stdout.write(
        f"{len(cases)} case{'' if len(cases) == 1 else 's'} in {files} file{'' if files == 1 else 's'}: valid\n"
    )
    return EXIT_OK


# ---------------------------------------------------------------- show

SHOW_HELP = """Usage: viewport-evals show <fixture.json> [--run <n>] [--config <path>]

Print a recorded run as a tree: agents, model calls, tools, approvals, skills and cost.
"""


def _ms(n: object) -> str:
    return f"  {round(n)}ms" if isinstance(n, (int, float)) and not isinstance(n, bool) else ""


def _err(e: Mapping[str, Any] | None) -> str:
    return f"{e['type']}: {e['message']}" if e else ""


def event_line(e: Mapping[str, Any], prices: PriceTable) -> str:  # noqa: PLR0911 - one line per event type
    """One line for one event."""
    t = e.get("type")
    if t == "agent":
        return (
            f"agent {e.get('name')}"
            + (f"  error {_err(e['error'])}" if e.get("error") else "")
            + _ms(e.get("latency_ms"))
        )
    if t == "model_call":
        u: Mapping[str, Any] = e.get("usage") or {}
        cost = call_cost(e, prices)
        tokens = f"{u.get('input_tokens') or 0} in / {u.get('output_tokens') or 0} out"
        return (
            f"model {e.get('model')}  {tokens}{_ms(e.get('latency_ms'))}"
            + ("" if cost is None else f"  {usd(cost)}")
            + (f"  error {_err(e['error'])}" if e.get("error") else "")
        )
    if t == "tool_call":
        outcome = f"error {_err(e['error'])}" if e.get("error") else format_value(e.get("result"))
        return f"tool {e.get('tool_name')} {format_value(e.get('args') or {})} -> {outcome}{_ms(e.get('latency_ms'))}"
    if t == "approval":
        return (
            f"approval {e.get('tool_name') or '?'} {e.get('decision')}"
            + (f" -> {e['status']}" if e.get("status") else "")
            + (f" by {e['decided_by']}" if e.get("decided_by") else "")
        )
    if t == "skill_load":
        return f"skill {e.get('skill')} {e.get('status') or 'loaded'}" + (
            "" if e.get("tokens") is None else f" ({e['tokens']} tokens)"
        )
    if t == "skill_unload":
        return f"skill {e.get('skill')} unloaded" + (f" ({e['reason']})" if e.get("reason") else "")
    if t == "handoff":
        return f"handoff {e.get('from_agent') or '?'} -> {e.get('to_agent')}"
    if t == "message":
        return f"message {e.get('role')}: {format_value(e.get('content'))}"
    rest = {k: v for k, v in e.items() if k not in ("type", "id", "parent_id")}
    return f"{t} {format_value(rest)}"


def tree_lines(t: Mapping[str, Any], prices: PriceTable) -> list[str]:
    """Children under their ``parent_id``, in event order."""
    evs: list[Mapping[str, Any]] = t.get("events") or []
    ids = {e["id"] for e in evs if e.get("id") is not None}
    children: dict[str | None, list[int]] = {}
    for i, e in enumerate(evs):
        pid = e.get("parent_id")
        parent = pid if pid is not None and pid in ids and pid != e.get("id") else None
        children.setdefault(parent, []).append(i)
    out: list[str] = []
    seen: set[int] = set()

    def walk(parent: str | None, depth: int) -> None:
        for i in children.get(parent, []):
            if i in seen:
                continue
            seen.add(i)
            out.append("  " * depth + event_line(evs[i], prices))
            if evs[i].get("id") is not None:
                walk(evs[i]["id"], depth + 1)

    walk(None, 0)
    return out


def show_fixture(text: str, path: str, prices: PriceTable, only: int | None = None) -> str:
    f = parse_fixture(text, path)
    head = [str(f["id"])]
    if f.get("recorded_at"):
        head.append(f"recorded {f['recorded_at']}")
    if f.get("recorder"):
        r = f["recorder"]
        head.append(f"by {r['language']} {r['package']} {r['version']}")
    lines = ["  ".join(head)]
    runs: list[Mapping[str, Any]] = f["runs"]
    if only is not None and not 1 <= only <= len(runs):
        raise UsageError(f"--run {only}: the fixture has {len(runs)} run(s)")
    for i, run in enumerate(runs):
        if only is not None and only != i + 1:
            continue
        t: Mapping[str, Any] = run["trajectory"]
        cost = trajectory_cost(t, prices)
        stats: dict[str, Any] = {
            "tools": tool_names(t),
            "model_calls": len(model_calls(t)),
            "tokens": token_totals(t).tokens,
            "cost_usd": None if cost.unpriced else cost.usd,
            "latency_ms": latency_ms(t),
        }
        replay = (
            "trajectory only (rescore)" if "exchanges" not in run else f"{len(run['exchanges'])} recorded exchanges"
        )
        lines.extend(["", f"run {i + 1} of {len(runs)}  {replay}"])
        lines.extend(f"  {line}" for line in tree_lines(t, prices))
        if t.get("error"):
            lines.append(f"  error: {_err(t['error'])}")
        if "output" in t:
            lines.append(f"  output: {format_value(t['output'])}")
        lat: float = stats["latency_ms"]
        lines.append(f"  {stats_line(stats)}" + (f" | {round(lat)}ms" if lat > 0 else ""))
    n = len(f.get("judgments") or {})
    if n:
        lines.extend(["", f"{n} cached judgment{'' if n == 1 else 's'}"])
    return "\n".join(lines) + "\n"


def _show_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("show", SHOW_HELP)
    _help(p)
    p.add_argument("paths", nargs="*")
    p.add_argument("--run")
    p.add_argument("--config")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(SHOW_HELP)
        return EXIT_OK
    if len(ns.paths) != 1:
        raise UsageError("show takes exactly one fixture path")
    only: int | None = None
    if ns.run is not None:
        if not re.fullmatch(r"-?\d+", ns.run):
            raise UsageError(f'--run must be a run number, got "{ns.run}"')
        only = int(ns.run)
    cfg = _load(io, ns.config)
    text = Path(io.cwd, ns.paths[0]).read_text(encoding="utf-8")
    io.stdout.write(show_fixture(text, ns.paths[0], cfg.prices, only))
    return EXIT_OK


# ---------------------------------------------------------------- schema

SCHEMA_HELP = """Usage: viewport-evals schema [<name>] [--project] [--config <path>]

Print a JSON Schema: case, fixture, report, verdict, run, index, world, invariants or trajectory_diff
(default case). --project writes .viewport/case.schema.json with your agents and assertion plugins.
"""
SCHEMA_NAMES = ("case", "fixture", "report", "verdict", "run", "index", "world", "invariants", "trajectory_diff")


def _schema_id(name: str) -> str:
    return f"https://getviewport.com/schemas/evals/{name}/v1.json"


def project_schema(cfg: EvalsConfig) -> dict[str, Any]:
    """The case schema narrowed to a project: agent names as an enum, ``use:`` items as the registered plugins."""
    base: dict[str, Any] = json.loads(json.dumps(SCHEMAS[_schema_id("case")]))
    agents = list(cfg.agents)
    plugins = list(cfg.assertions)
    use_items: dict[str, Any] = {
        "anyOf": [
            {"enum": plugins},
            *(
                {"type": "object", "properties": {n: {}}, "required": [n], "additionalProperties": False}
                for n in plugins
            ),
        ]
    }

    def visit(node: Any) -> None:
        if isinstance(node, list):
            for n in node:  # pyright: ignore[reportUnknownVariableType]
                visit(n)
            return
        if not isinstance(node, dict):
            return
        props = node.get("properties")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        if isinstance(props, dict):
            agent = props.get("agent")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
            if agents and isinstance(agent, dict) and agent.get("type") == "string":  # pyright: ignore[reportUnknownMemberType]
                props["agent"] = {**agent, "enum": agents}
            use = props.get("use")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
            if plugins and isinstance(use, dict) and use.get("type") == "array":  # pyright: ignore[reportUnknownMemberType]
                props["use"] = {**use, "items": use_items}
        for v in list(cast("dict[str, Any]", node).values()):
            visit(v)

    visit(base)
    return {
        **base,
        "$id": "https://getviewport.com/schemas/evals/case/v1.project.json",
        "description": "Generated by viewport-evals schema --project. Do not edit.",
    }


def _schema_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("schema", SCHEMA_HELP)
    _help(p)
    p.add_argument("names", nargs="*")
    p.add_argument("--project", action="store_true")
    p.add_argument("--config")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(SCHEMA_HELP)
        return EXIT_OK
    name = ns.names[0] if ns.names else "case"
    if name not in SCHEMA_NAMES or len(ns.names) > 1:
        raise UsageError(f"schema takes one of {', '.join(SCHEMA_NAMES)}")
    if not ns.project:
        io.stdout.write(stable_json(SCHEMAS[_schema_id(name)], indent=2) + "\n")
        return EXIT_OK
    if name != "case":
        raise UsageError("--project applies to the case schema only")
    cfg = _load(io, ns.config)
    out = Path(cfg.root_dir, ".viewport", "case.schema.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(stable_json(project_schema(cfg), indent=2) + "\n", encoding="utf-8", newline="\n")
    io.stdout.write(
        f"wrote {show_path(out, io.cwd)}\nPoint case files at it with a path relative to each file, "
        "e.g. # yaml-language-server: $schema=../.viewport/case.schema.json\n"
    )
    return EXIT_OK


# ---------------------------------------------------------------- init

INIT_HELP = """Usage: viewport-evals init [--no-ci]

Create evals/agent.py, evals/example.yaml and .github/workflows/evals.yml, and print the pyproject section.
Existing files are left alone.
"""

INIT_FILES: Mapping[str, str] = {
    "evals/agent.py": '''"""The agent every YAML case runs. Replace this echo with yours, for example:

    def run(prompt: str) -> str:
        return support_agent.run(prompt)
"""


def run(prompt: str) -> str:
    return f"You said: {prompt}"
''',
    "evals/example.yaml": """# yaml-language-server: $schema=https://getviewport.com/schemas/evals/case/v1.json
description: Replace this with a case for your agent.
input: "My order A-1001 arrived damaged."
allow_empty: true # the starter agent calls no model; delete this line once yours does
expect:
  # Test the world, not the path. First, what changed: give your agent tools on a simulated world (declare it under
  # world: in this file and in your config), then assert its end state, for example:
  #   world: { shop: { changed: ["$.refunds['R-1001']"] } }
  # Then the guard rules: a tool it must never call, and a turn and token budget. Add cost_usd to the budget once
  # your model has a price (built in for common models, or under pricing in your config); unpriced fails closed.
  invariants:
    - name: never delete an account
      never: { tool: delete_account }
  model_calls: { max: 10 }
  budget: { tokens: 20000 }
  output: { contains: "A-1001" }
  # Pin the exact tool sequence only where order truly matters (a refund amount that comes from a lookup):
  # tools: { exactly: ~ }   # run with --accept to fill this from a recording, then review the diff
""",
    ".github/workflows/evals.yml": """name: evals
on: [pull_request]
permissions:
  contents: read
jobs:
  evals:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: astral-sh/setup-uv@1db35dd8eee11c5894872e0b383ae6c406cf738d # v10.4.0
      - run: uv sync
      # Replay: no model calls, no keys; a missing fixture fails the case. CI selects it too; --mode makes it explicit.
      - run: uv run viewport-evals run --mode replay --reporter junit=reports/evals.xml
""",
}

INIT_NEXT = """
Add this to pyproject.toml:

  [tool.viewport.evals]
  agent = "evals.agent:run"

YAML cases also run under pytest: `pytest evals/`.
Next: uv run viewport-evals run
"""


def _init_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("init", INIT_HELP)
    _help(p)
    p.add_argument("--no-ci", action="store_true")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(INIT_HELP)
        return EXIT_OK
    for rel, text in INIT_FILES.items():
        if ns.no_ci and rel.startswith(".github/"):
            continue
        path = Path(io.cwd, rel)
        if path.exists():
            io.stdout.write(f"exists   {rel} (left alone)\n")
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")
        io.stdout.write(f"created  {rel}\n")
    io.stdout.write(INIT_NEXT)
    return EXIT_OK


# ---------------------------------------------------------------- import

IMPORT_HELP = """Usage: viewport-evals import <source> --case <id> [options]

Turn production traces into regression tests: a fixture whose runs are the traces (source: imported), plus a case
file with ~ placeholders when --case names a new case.

Sources:
  langfuse:<trace id>       LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL
  langsmith:<trace id>      LANGSMITH_API_KEY, LANGSMITH_ENDPOINT, LANGSMITH_PROJECT_ID (optional)
  braintrust:<root span id> BRAINTRUST_API_KEY, BRAINTRUST_PROJECT_ID, BRAINTRUST_API_URL
  <file | directory>        trajectory JSON or JSONL segments, trajectory store records, OTLP JSON,
                            or a Langfuse, LangSmith or Braintrust export

Options:
  --case <id>        the case to write (required)
  --sample <n>       pick n traces and write one case each (<id>-1, <id>-2, ...)
  --tag <tag>        add a tag to new cases (repeatable), e.g. --tag golden
  --redact <keys>    extra comma-separated keys whose values are redacted
  --dir <dir>        where new cases go (default: the first cases glob's directory)
  --append           add runs to an existing fixture instead of replacing it
  --out <file>       write the fixture here (one case only; no case file)
  --config <path>    config file
"""


def parse_trace(text: str, name: str) -> list[dict[str, Any]]:
    """One trajectory per trace in a file's text (any format ``viewport-evals import`` reads)."""
    return [t["trajectory"] for t in parse_traces(text, name)]


def cases_dir_of(globs: Sequence[str]) -> str:
    """The directory of the first cases glob before any wildcard: ``evals/**/*.yaml`` -> ``evals``."""
    first = globs[0] if globs else "evals/**/*.yaml"
    fixed: list[str] = []
    for part in first.split("/"):
        if re.search(r"[*?[{]", part) or part.endswith((".yaml", ".yml")):
            break
        fixed.append(part)
    return "/".join(fixed) or "."


def imported_input(trace: ImportedTrace) -> str:
    """The ``input`` an imported case is written with: the prompt, else the input's JSON."""
    raw = trace["trajectory"].get("input")
    prompt = prompt_of(raw)
    if prompt is not None:
        return prompt
    return "" if raw is None else json.dumps(raw, ensure_ascii=False, separators=(",", ":"))


def _q(s: str) -> str:
    """Every value is double-quoted, its line breaks and control characters escaped: data never becomes YAML syntax."""
    return double_quoted(s)


def imported_case_yaml(case_id: str, trace: ImportedTrace, source: str, tags: Sequence[str]) -> str:
    """A new case for an imported trace, with ``~`` placeholders for ``run --accept``. The same text as TypeScript's
    ``importedCaseYaml``. Untrusted values are double-quoted scalars, and in comments are escaped by ``comment_text``,
    so a line break in a trace id cannot add keys to the case."""
    tid = trace.get("id")
    description = f"Imported {trace['format']} trace" + (f" {tid}" if tid else "") + "."
    from_trace = f" (trace {comment_text(tid)})" if tid and not source.endswith(tid) else ""
    lines = [
        f"# Imported from {comment_text(source)}{from_trace} by viewport-evals import.",
        "# Review it, run `viewport-evals run --accept` to fill the ~ placeholders, then commit the case and fixture.",
        f"id: {_q(case_id)}",
        f"description: {_q(description)}",
        f"tags: [{', '.join(_q(t) for t in ['imported', *[t for t in tags if t != 'imported']])}]",
    ]
    if prompt_of(trace["trajectory"].get("input")) is None:
        lines.append("# The trace input holds no plain prompt: this is its JSON. Edit it to what the agent receives.")
    lines.append(f"input: {_q(imported_input(trace))}")
    lines += [
        "replay:",
        "  tools: recorded",
        "expect:",
        "  tools:",
        "    exactly: ~",
        "  model_calls: ~",
        "  budget:",
        "    tokens: ~",
        "    cost_usd: ~",
        "  baseline:",
        "    tools: same",
        "    cost_usd:",
        '      max_increase: "20%"',
        "",
    ]
    return "\n".join(lines)


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    replace_with_retry(tmp, path)


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _write_import(
    io: CliIo, root: str, path: str, runs: list[dict[str, Any]], append: bool, fresh: dict[str, Any]
) -> None:
    """Write the imported runs: appended to the fixture at ``path`` with ``--append``, else ``fresh``. The fixture
    stays inside ``root`` (``assert_contained``)."""
    existing = file_fixture_store.read(path) if append else None
    fixture = {**existing, "runs": [*existing["runs"], *runs]} if existing is not None else fresh
    FileFixtureStore(root).write(path, fixture)
    io.stdout.write(f"{'appended' if existing else 'wrote'} {_plural(len(runs), 'run')} to {show_path(path, io.cwd)}\n")


def _import_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("import", IMPORT_HELP)
    _help(p)
    p.add_argument("paths", nargs="*")
    for flag in ("--case", "--sample", "--redact", "--dir", "--out", "--config"):
        p.add_argument(flag)
    p.add_argument("--tag", action="append", default=[])
    p.add_argument("--append", action="store_true")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(IMPORT_HELP)
        return EXIT_OK
    if len(ns.paths) != 1:
        raise UsageError("import takes exactly one source (a file, a directory, or langfuse:<id>)")
    if not ns.case:
        raise UsageError("import needs --case <id>")
    sample = _positive_int("sample", ns.sample)
    if sample is not None and ns.out:
        raise UsageError("--out writes one fixture; it cannot be used with --sample")
    source: str = ns.paths[0]
    redact = [k.strip() for k in (ns.redact or "").split(",") if k.strip()]
    traces = import_traces(source, cwd=io.cwd, env=io.env, redact=redact)
    if sample is not None:
        traces = sample_traces(traces, sample)
    cfg = _load(io, ns.config)
    now = io.now().isoformat(timespec="milliseconds").replace("+00:00", "Z")
    label = source if parse_source(source) else show_path(os.path.join(io.cwd, source), io.cwd)

    def show(path: str | Path) -> str:
        return show_path(path, io.cwd)

    def run_of(t: ImportedTrace) -> dict[str, Any]:
        return {"source": "imported", "trajectory": t["trajectory"]}

    if ns.out:
        runs = [run_of(t) for t in traces]
        fresh = {"$schema": FIXTURE_SCHEMA_URL, "id": ns.case, "recorded_at": now, "runs": runs}
        _write_import(io, io.cwd, str(Path(io.cwd, ns.out)), runs, ns.append, fresh)
        return EXIT_OK

    known = {lc.case["id"]: lc for lc in load_cases(cfg.cases, cwd=cfg.root_dir)}
    groups = [(ns.case, traces)] if sample is None else [(f"{ns.case}-{i + 1}", [t]) for i, t in enumerate(traces)]
    cases_dir = Path(cfg.root_dir, ns.dir or cases_dir_of(cfg.cases))
    for case_id, group in groups:
        found = known.get(case_id)
        runs = [run_of(t) for t in group]
        if found is not None:
            case_file, case = found.file, found.case
        else:
            target = cases_dir / f"{case_id}.yaml"
            if target.exists():
                raise UsageError(f'{show(target)} exists but holds no case "{case_id}"')
            case_file, case = str(target), {"id": case_id, "input": imported_input(group[0])}
            # Both paths are checked before anything is written, so a refused fixture leaves no orphan case file.
            assert_contained(case_file, cfg.root_dir)
            assert_contained(fixture_path_for(case, case_file, cfg.fixtures_dir), cfg.root_dir)
            _write_atomic(target, imported_case_yaml(case_id, group[0], label, ns.tag))
            io.stdout.write(f"wrote case {case_id} to {show(target)}\n")
        _write_import(
            io,
            cfg.root_dir,
            fixture_path_for(case, case_file, cfg.fixtures_dir),
            runs,
            ns.append,
            new_fixture(case, runs, now),
        )
    if any(case_id not in known for case_id, _ in groups):
        io.stdout.write("next: viewport-evals run --accept, then review and commit the diff\n")
    return EXIT_OK


# ---------------------------------------------------------------- diff

DIFF_HELP = """Usage: viewport-evals diff <baseline> <candidate> [options]
       viewport-evals diff --against imported <candidate> [options]

Compare two runs: tool steps aligned by LCS with argument diffs, the output, and model call, token, cost and
latency deltas. Each side is a fixture, a report (--case), a trajectory JSON or JSONL file, or an import source.

Options:
  --against imported  baseline = the imported trace (the candidate fixture's, or the --case fixture's)
  --case <id>         the case to read from a report, or whose fixture holds the imported baseline
  --run <n>           which run (1-based, default 1)
  --json              print the diff as JSON (evals/trajectory_diff/v1)
  --out <file>        also write the JSON here
  --fail-on-change    exit 1 when anything changed
  --config <path>     config file
"""


def _diff_side(source: str, io: CliIo, case_id: str | None, run: int) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """One side of a diff: its trajectory, and the imported trajectory behind it when it is a fixture run."""
    try:
        loaded: object = json.loads(Path(io.cwd, source).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        loaded = None
    doc: dict[str, Any] = cast("dict[str, Any]", loaded) if isinstance(loaded, dict) else {}
    i = run - 1
    if isinstance(doc.get("id"), str) and isinstance(doc.get("runs"), list):
        runs: list[dict[str, Any]] = doc["runs"]
        if i >= len(runs):
            raise UsageError(f"{source}: no run {run} ({len(runs)} recorded)")
        return runs[i]["trajectory"], imported_of(runs[i])
    if isinstance(doc.get("verdicts"), list):
        verdicts: list[dict[str, Any]] = doc["verdicts"]
        picked = [v for v in verdicts if v.get("id") == case_id] if case_id else verdicts
        if len(picked) != 1:
            raise UsageError(
                f'{source}: no case "{case_id}"'
                if case_id
                else f"{source} holds {len(verdicts)} cases; pass --case <id>"
            )
        vruns: list[dict[str, Any]] = picked[0].get("runs") or []
        t = vruns[i].get("trajectory") if i < len(vruns) else None
        if t is None:
            raise UsageError(f"{source}: case {picked[0].get('id')} has no trajectory for run {run}")
        return t, None
    traces = import_traces(source, cwd=io.cwd, env=io.env)
    if i >= len(traces):
        raise UsageError(f"{source}: no trace {run} ({len(traces)} found)")
    return traces[i]["trajectory"], None


def _case_import(io: CliIo, case_id: str | None, config: str | None, run: int) -> dict[str, Any]:
    """The imported trace in a case's fixture, for ``--against imported`` with a candidate that holds none."""
    if not case_id:
        raise UsageError("the candidate holds no imported trace; pass --case <id> to use its fixture")
    cfg = _load(io, config)
    lc = next((x for x in load_cases(cfg.cases, cwd=cfg.root_dir) if x.case["id"] == case_id), None)
    if lc is None:
        raise UsageError(f'no case "{case_id}" in {", ".join(cfg.cases)}')
    fixture = file_fixture_store.read(fixture_path_for(lc.case, lc.file, cfg.fixtures_dir))
    runs: list[dict[str, Any]] = (fixture or {}).get("runs") or []
    imported = imported_of(runs[run - 1] if run - 1 < len(runs) else runs[0] if runs else None)
    if imported is None:
        raise UsageError(f'case "{case_id}" has no imported trace in its fixture')
    return imported


def _diff_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("diff", DIFF_HELP)
    _help(p)
    p.add_argument("paths", nargs="*")
    for flag in ("--against", "--case", "--run", "--out", "--config"):
        p.add_argument(flag)
    p.add_argument("--json", action="store_true")
    p.add_argument("--fail-on-change", action="store_true")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(DIFF_HELP)
        return EXIT_OK
    run = _positive_int("run", ns.run) or 1
    if ns.against is not None:
        if ns.against != "imported":
            raise UsageError(f'--against takes "imported", got "{ns.against}"')
        if len(ns.paths) != 1:
            raise UsageError("diff --against imported takes one candidate")
        candidate, imported = _diff_side(ns.paths[0], io, ns.case, run)
        baseline = imported if imported is not None else _case_import(io, ns.case, ns.config, run)
        source = imported_label(baseline) or "imported"
    else:
        if len(ns.paths) != 2:
            raise UsageError("diff takes a baseline and a candidate")
        baseline, _ = _diff_side(ns.paths[0], io, ns.case, run)
        candidate, _ = _diff_side(ns.paths[1], io, ns.case, run)
        source = ns.paths[0]
    try:
        prices: PriceTable | None = _load(io, ns.config).prices
    except (ViewportError, OSError):
        prices = None
    d = trajectory_diff(baseline, candidate, prices=prices, source=source)
    text = stable_json(d, indent=2) + "\n"
    if ns.out:
        Path(io.cwd, ns.out).write_text(text, encoding="utf-8", newline="\n")
    io.stdout.write(text if ns.json else format_diff(d))
    return 1 if ns.fail_on_change and not unchanged(d) else EXIT_OK


# ---------------------------------------------------------------- migrate, conformance


def _migrate_command(args: Sequence[str], io: CliIo) -> int:
    if any(a in ("-h", "--help") for a in args):
        io.stdout.write("Usage: viewport-evals migrate [globs...]\n\nUpgrade pre-v1 cases and fixtures.\n")
        return EXIT_OK
    io.stderr.write(
        "migrate upgrades cases written for the pre-v1 TypeScript package; run it there: npx viewport-evals migrate\n"
    )
    return EXIT_USAGE


def _conformance_command(args: Sequence[str], io: CliIo) -> int:
    p = _parser("conformance", "viewport-evals conformance [--emit] [root]")
    p.add_argument("root", nargs="?", default="spec/conformance")
    p.add_argument("--emit", action="store_true")
    ns = p.parse_args(list(args))
    outputs = asyncio.run(run_conformance(Path(io.cwd, ns.root)))
    io.stdout.write(emit_lines(outputs) if ns.emit else f"{len(outputs)} vectors\n")
    return EXIT_OK


def _ui_command(args: Sequence[str], io: CliIo) -> int:
    try:
        return ui_command(args, io)
    except ResultsUsageError as err:
        raise UsageError(str(err)) from err


def _results_command(args: Sequence[str], io: CliIo) -> int:
    try:
        return results_command(args, io)
    except ResultsUsageError as err:
        raise UsageError(str(err)) from err


COMMANDS: Mapping[str, Callable[[Sequence[str], CliIo], int]] = {
    "run": _run_command,
    "validate": _validate_command,
    "show": _show_command,
    "schema": _schema_command,
    "init": _init_command,
    "import": _import_command,
    "diff": _diff_command,
    "migrate": _migrate_command,
    "ui": _ui_command,
    "results": _results_command,
    "conformance": _conformance_command,
}


def main(argv: Sequence[str] | None = None, io: CliIo | None = None) -> int:
    """Run the CLI and return its exit code."""
    io = io or CliIo()
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("help", "--help", "-h"):
        io.stdout.write(HELP)
        return EXIT_USAGE if not args else EXIT_OK
    name, rest = args[0], args[1:]
    if name in ("--version", "-v"):
        io.stdout.write(f"{VERSION}\n")
        return EXIT_OK
    command = COMMANDS.get(name)
    if command is None:
        io.stderr.write(f'unknown command "{name}"\n\n{HELP}')
        return EXIT_USAGE
    try:
        return command(rest, io)
    except UsageError as err:
        io.stderr.write(f"viewport-evals {name}: {err}\n")
    except SpecError as err:
        io.stderr.write("\n".join(format_issue(i) for i in err.issues) + "\n")
    except ViewportError as err:
        io.stderr.write(f"{err.code}: {err.message}\n")
    return EXIT_USAGE


def entrypoint() -> None:
    """Console script."""
    raise SystemExit(main())
