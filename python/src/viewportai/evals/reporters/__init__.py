"""Reporters: ``pretty`` (terminal), ``json`` (``evals/report/v1``), ``junit``, ``markdown`` (PR comment sized) and
``github`` (annotations plus step summary). Same output as the TypeScript reporters, byte for byte, except the
``tool`` block of the JSON report."""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol, cast, runtime_checkable

from viewportai.core import stable_json
from viewportai.core.yaml import load_yaml

from .._errors import ConfigError
from .._util import did_you_mean
from ._exporters import EXPORTERS
from ._format import (
    LABELS,
    Writer,
    counts_text,
    emit_text,
    failed_runs,
    headline,
    millis,
    recorded_text,
    runs_text,
    seconds,
    stats_line,
    strip_trajectories,
    to_fixed,
)

if TYPE_CHECKING:
    from .._run.runner import Report, Verdict

__all__ = [
    "REPORTERS",
    "Reporter",
    "RunStartInfo",
    "Writer",
    "annotation",
    "case_line",
    "combine_reporters",
    "counts_text",
    "escape_data",
    "escape_property",
    "format_json_report",
    "format_junit",
    "format_markdown",
    "github_reporter",
    "json_reporter",
    "junit_reporter",
    "markdown_reporter",
    "note_lines",
    "pretty_reporter",
    "report_data",
    "reporter_for",
    "stats_line",
    "summary_lines",
    "use_color",
    "verdict_lines",
]


@dataclass(frozen=True, slots=True)
class RunStartInfo:
    mode: str
    cases: int
    ci: bool


@runtime_checkable
class Reporter(Protocol):
    """``on_run_start``, ``on_case_done(verdict)``, ``on_run_end(report)``; every hook optional (no-ops)."""

    name: str

    def on_run_start(self, info: RunStartInfo) -> None: ...
    def on_case_done(self, verdict: Verdict) -> None: ...
    def on_run_end(self, report: Report) -> None: ...


class BaseReporter:
    name = "base"

    def on_run_start(self, info: RunStartInfo) -> None:
        return None

    def on_case_done(self, verdict: Verdict) -> None:
        return None

    def on_run_end(self, report: Report) -> None:
        return None


# ---------------------------------------------------------------- pretty

_CODES = {"red": 31, "green": 32, "yellow": 33, "dim": 2, "bold": 1}
_STATUS_STYLE = {"pass": "green", "fail": "red", "error": "red", "skip": "yellow", "xfail": "yellow", "xpass": "red"}
Paint = Callable[[str, str], str]


def _plain(s: str, _style: str) -> str:
    return s


def use_color(out: object, env: Mapping[str, str]) -> bool:
    if env.get("NO_COLOR"):
        return False
    if env.get("FORCE_COLOR") not in (None, "", "0"):
        return True
    isatty = getattr(out, "isatty", None)
    return bool(isatty()) if callable(isatty) else False


def verdict_lines(v: Verdict, paint: Paint = _plain) -> list[str]:
    label = paint(LABELS[v["status"]], _STATUS_STYLE[v["status"]])
    extra = [runs_text(v)]
    if v["status"] == "error" and v.get("error"):
        extra.append(f"{v['error']['code']}: {v['error']['message']}")
    elif v["status"] == "xpass":
        extra.append("passed, but marked xfail" + (f": {v['reason']}" if v.get("reason") else ""))
    elif v["status"] in ("skip", "xfail") and v.get("reason"):
        extra.append(v["reason"])
    from .._matrix import flake_line  # noqa: PLC0415 - _matrix imports this package's _format

    flake = flake_line(v)
    if flake:
        extra.append(paint(flake, "yellow" if v["flake"]["status"] == "flaky" else "red"))
    name = f"{v['id']} [{v['model']}]" if v.get("model") is not None else v["id"]
    lines = ["  ".join([f"{label} {name}", *(x for x in extra if x), paint(millis(v.get("duration_ms")), "dim")])]
    if v["status"] in ("fail", "xpass"):
        runs = failed_runs(v)
        for index, run, failed in runs:
            indent = "    " if v["total"] > 1 else "  "
            if v["total"] > 1:
                lines.append(f"  run {index} of {v['total']}:")
            lines.extend(f"{indent}{paint('x', 'red')} {a['name']}: {a['message']}" for a in failed)
            lines.append(f"{indent}  {paint(stats_line(run['stats']), 'dim')}")
        hidden = sum(1 for r in v["runs"] if not r["passed"]) - len(runs)
        if hidden > 0:
            lines.append(f"  ... {hidden} more failed run{'' if hidden == 1 else 's'}")
    lines.extend(f"  {paint('note', 'yellow')} {name}: {note}" for name, note in note_lines(v))
    return lines


def note_lines(v: Verdict) -> list[tuple[str, str]]:
    """Each assertion note of a verdict (an invariant whose ``each`` matched nothing), once per name and note, in run
    order."""
    seen: dict[tuple[str, str], None] = {}
    for run in v["runs"]:
        for a in run["assertions"]:
            if isinstance(a.get("note"), str):
                seen.setdefault((a["name"], a["note"]), None)
    return list(seen)


def summary_lines(report: Report, paint: Paint = _plain) -> list[str]:
    from .._matrix import models_table  # noqa: PLC0415 - _matrix imports this package's _format

    out = [""]
    if report.get("models"):
        out.extend([*models_table(report["models"]), ""])
    if report.get("flakes"):
        out.append(f"flaky: {report['flakes']['flaky']}, regressed: {report['flakes']['regressed']}")
    rec = recorded_text(report)
    if rec:
        out.append(paint(rec, "yellow"))
    text = f"{counts_text(report['counts'])} ({report['mode']}) in {seconds(report['duration_ms'])}"
    out.append(paint(text, "bold" if report["ok"] else "red"))
    return out


class _Pretty(BaseReporter):
    name = "pretty"

    def __init__(self, out: Writer, color: bool) -> None:
        self.out = out
        self.paint: Paint = (lambda s, style: f"\x1b[{_CODES[style]}m{s}\x1b[0m") if color else _plain

    def on_case_done(self, verdict: Verdict) -> None:
        self.out.write("\n".join(verdict_lines(verdict, self.paint)) + "\n")

    def on_run_end(self, report: Report) -> None:
        self.out.write("\n".join(summary_lines(report, self.paint)) + "\n")


def pretty_reporter(
    *,
    out: Writer | None = None,
    color: bool | None = None,
    env: Mapping[str, str] | None = None,
    path: str | None = None,
) -> Reporter:
    w = out or sys.stdout
    return _Pretty(w, use_color(w, os.environ if env is None else env) if color is None else color)


# ---------------------------------------------------------------- json


def report_data(report: Report) -> Report:
    return {**report, "verdicts": [strip_trajectories(v) for v in report["verdicts"]]}


def format_json_report(report: Report) -> str:
    return stable_json(report_data(report), indent=2) + "\n"


class _FileReporter(BaseReporter):
    def __init__(self, name: str, fmt: Callable[[Report], str], out: Writer | None, path: str | None) -> None:
        self.name = name
        self._fmt, self._out, self._path = fmt, out, path

    def on_run_end(self, report: Report) -> None:
        emit_text(self._fmt(report), out=self._out, path=self._path)


def json_reporter(
    *, out: Writer | None = None, path: str | None = None, env: Mapping[str, str] | None = None
) -> Reporter:
    return _FileReporter("json", format_json_report, out, path)


# ---------------------------------------------------------------- junit

_XML_BAD = re.compile("[^\t\n\r\x20-퟿-�\U00010000-\U0010ffff]")


def _xml(s: str) -> str:
    return _XML_BAD.sub("", s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _secs(ms: float | None) -> str:
    return to_fixed((ms or 0) / 1000, 3)


def _details(v: Verdict) -> str:
    lines: list[str] = []
    for index, run, failed in failed_runs(v, float("inf")):
        if v["total"] > 1:
            lines.append(f"run {index} of {v['total']}:")
        lines.extend(f"x {a['name']}: {a['message']}" for a in failed)
        lines.append(stats_line(run["stats"]))
    return "\n".join(lines)


def _testcase(v: Verdict) -> str:
    classname = _xml(v.get("file") or "cases")
    head = f'    <testcase classname="{classname}" name="{_xml(v["id"])}" time="{_secs(v.get("duration_ms"))}"'
    status = v["status"]
    if status == "pass":
        return f"{head}/>"
    if status in ("skip", "xfail"):
        reason = v.get("reason")
        msg = ("expected failure" + (f": {reason}" if reason else "")) if status == "xfail" else (reason or "skipped")
        return f'{head}>\n      <skipped message="{_xml(msg)}"/>\n    </testcase>'
    if status == "error":
        err: Mapping[str, str] = v.get("error") or {}
        attrs = f'type="{_xml(err.get("code", "error"))}" message="{_xml(err.get("message", ""))}"'
        return f"{head}>\n      <error {attrs}/>\n    </testcase>"
    return f'{head}>\n      <failure message="{_xml(headline(v))}">{_xml(_details(v))}</failure>\n    </testcase>'


def format_junit(report: Report) -> str:
    groups: dict[str, list[Verdict]] = {}
    for v in report["verdicts"]:
        groups.setdefault(v.get("file") or "cases", []).append(v)

    def count(vs: Sequence[Verdict], *s: str) -> int:
        return sum(1 for v in vs if v["status"] in s)

    suites: list[str] = []
    for file, vs in groups.items():
        time = sum(v.get("duration_ms") or 0 for v in vs)
        attrs = (
            f'name="{_xml(file)}" tests="{len(vs)}" failures="{count(vs, "fail", "xpass")}" '
            f'errors="{count(vs, "error")}" skipped="{count(vs, "skip", "xfail")}" time="{_secs(time)}"'
        )
        suites.append(f"  <testsuite {attrs}>\n" + "\n".join(_testcase(v) for v in vs) + "\n  </testsuite>")
    c = report["counts"]
    head = (
        f'<testsuites name="viewport-evals" tests="{len(report["verdicts"])}" failures="{c["fail"] + c["xpass"]}" '
        f'errors="{c["error"]}" skipped="{c["skip"] + c["xfail"]}" time="{_secs(report["duration_ms"])}">'
    )
    body = "\n".join(suites) + ("\n" if suites else "")
    return f'<?xml version="1.0" encoding="UTF-8"?>\n{head}\n{body}</testsuites>\n'


def junit_reporter(
    *, out: Writer | None = None, path: str | None = None, env: Mapping[str, str] | None = None
) -> Reporter:
    return _FileReporter("junit", format_junit, out, path)


# ---------------------------------------------------------------- markdown

MARKDOWN_LIMIT = 60_000

_LINK = re.compile(r"[\[\]()]")


def _html(s: str) -> str:
    """Model output, tool results and error messages reach PR comments and ``$GITHUB_STEP_SUMMARY``, so none of it
    may become HTML or a link: ``&``, ``<`` and ``>`` are escaped. TypeScript's markdown reporter is byte-identical."""
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _prose(s: str) -> str:
    """Also backslashes and the link brackets ``[``, ``]``, ``(`` and ``)``."""
    return _LINK.sub(lambda m: "\\" + m.group(0), _html(s.replace("\\", "\\\\")))


def _cell(s: str) -> str:
    """Also keeps a table row on one line."""
    return re.sub(r"\r?\n", " ", _prose(s).replace("|", "\\|"))


def _code(s: str) -> str:
    """A code span; a backtick inside becomes ``'``, so the span cannot end early. Markdown renders no HTML in one."""
    return "`" + s.replace("`", "'") + "`"


def _code_cell(s: str) -> str:
    """A code span in a table cell: ``|`` escaped (GitHub reads ``\\|`` as a pipe in a span too), one line."""
    return _code(re.sub(r"\r?\n", " ", s.replace("|", "\\|")))


def _case_details(v: Verdict) -> str:
    lines = [
        # The summary line is an HTML block, where a code span is not markdown: escape what it holds.
        f"<details><summary>{LABELS[v['status']]} {_code(_html(v['id']))}"
        + (f" in {_code(_html(v['file']))}" if v.get("file") else "")
        + "</summary>",
        "",
    ]
    if v.get("error"):
        lines.append(f"- {_code(v['error']['code'])}: {_prose(v['error']['message'])}")
    for index, run, failed in failed_runs(v):
        if v["total"] > 1:
            lines.append(f"- run {index} of {v['total']}")
        pad = "  " if v["total"] > 1 else ""
        lines.extend(f"{pad}- {_code(a['name'])}: {_prose(a['message'])}" for a in failed)
        lines.append(f"{pad}- {stats_line(run['stats'])}")
    lines.extend(["", "</details>"])
    return "\n".join(lines)


def format_markdown(report: Report, limit: int = MARKDOWN_LIMIT) -> str:
    bad = [v for v in report["verdicts"] if v["status"] in ("fail", "error", "xpass")]
    head = [
        f"### Viewport Evals: {counts_text(report['counts'])} ({report['mode']}) in {seconds(report['duration_ms'])}",
        "",
        "",
    ]
    rec = recorded_text(report)
    if rec:
        head[2:2] = [f"> {rec}", ""]
    from .._matrix import flake_line, models_markdown  # noqa: PLC0415 - _matrix imports this package's _format

    if report.get("models"):
        head[len(head) - 1 : len(head) - 1] = [*models_markdown(report["models"]), ""]
    if report.get("flakes"):
        f = report["flakes"]
        head[len(head) - 1 : len(head) - 1] = [f"Flaky: {f['flaky']}, regressed: {f['regressed']}", ""]
    if not bad:
        return "\n".join(head) + ("All cases passed.\n" if report["verdicts"] else "No cases ran.\n")
    table = ["| Status | Case | Runs | Why |", "|---|---|---|---|"]
    for v in bad:
        name = f"{v['id']} [{v['model']}]" if v.get("model") is not None else v["id"]
        why = "; ".join(x for x in (headline(v), flake_line(v)) if x)
        table.append(f"| {LABELS[v['status']]} | {_code_cell(name)} | {runs_text(v) or '1'} | {_cell(why)} |")
    text = "\n".join(head) + "\n".join(table) + "\n"

    def note(n: int) -> str:
        return f"\n_{n} more case{'' if n == 1 else 's'} not shown: see the full report._\n"

    for i, v in enumerate(bad):
        block = f"\n{_case_details(v)}\n"
        if len(text) + len(block) + len(note(len(bad))) > limit:
            return text + note(len(bad) - i)
        text += block
    return text


def markdown_reporter(
    *, out: Writer | None = None, path: str | None = None, env: Mapping[str, str] | None = None
) -> Reporter:
    return _FileReporter("markdown", format_markdown, out, path)


# ---------------------------------------------------------------- github


def escape_data(s: str) -> str:
    return s.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def escape_property(s: str) -> str:
    return escape_data(s).replace(":", "%3A").replace(",", "%2C")


def case_line(file: str, case_id: str, read: Callable[[str], str] | None = None) -> int | None:
    """The line a case starts on, for annotations."""
    try:
        text = read(file) if read is not None else open(file, encoding="utf-8").read()  # noqa: SIM115
        doc = load_yaml(text, file=file)
    except Exception:
        return None
    value: Any = doc.value
    if isinstance(value, dict) and "cases" in value:
        cases = cast("list[object]", value["cases"])
        i = next(
            (n for n, c in enumerate(cases) if isinstance(c, dict) and cast("dict[str, Any]", c).get("id") == case_id),
            -1,
        )
        if i < 0:
            return None
        pos = doc.locate(["cases", i])
        return pos.line if pos else None
    pos = doc.locate(["id"] if isinstance(value, dict) and "id" in value else [])
    return pos.line if pos else 1


def annotation(v: Verdict, line: int | None = None) -> str | None:
    if v["status"] not in ("fail", "error", "xpass"):
        return None
    props: list[str] = []
    if v.get("file") is not None:
        props.append(f"file={escape_property(v['file'])}")
    if line is not None:
        props.append(f"line={line}")
    props.append(f"title={escape_property('viewport-evals: ' + v['id'])}")
    body = [headline(v)]
    for _i, _run, failed in failed_runs(v):
        body.extend(f"{a['name']}: {a['message']}" for a in failed[1:])
    return f"::error {','.join(props)}::{escape_data(chr(10).join(dict.fromkeys(body)))}"


class _GitHub(BaseReporter):
    name = "github"

    def __init__(self, out: Writer, env: Mapping[str, str], path: str | None) -> None:
        self.out, self.env, self.path = out, env, path
        self._lines: dict[tuple[str, str], int | None] = {}

    def on_case_done(self, verdict: Verdict) -> None:
        if verdict["status"] not in ("fail", "error", "xpass"):
            return
        line: int | None = None
        if verdict.get("file") is not None:
            key = (verdict["file"], verdict["id"])
            if key not in self._lines:
                self._lines[key] = case_line(*key)
            line = self._lines[key]
        a = annotation(verdict, line)
        if a:
            self.out.write(a + "\n")

    def on_run_end(self, report: Report) -> None:
        rec = recorded_text(report)
        if rec:
            self.out.write(f"::warning title=viewport-evals::{escape_data(rec)}\n")
        summary = self.path or self.env.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8", newline="\n") as fh:
                fh.write(format_markdown(report))


def github_reporter(
    *, out: Writer | None = None, path: str | None = None, env: Mapping[str, str] | None = None
) -> Reporter:
    return _GitHub(out or sys.stdout, os.environ if env is None else env, path)


# ---------------------------------------------------------------- registry

REPORTERS: Mapping[str, Callable[..., Reporter]] = {
    "pretty": pretty_reporter,
    "json": json_reporter,
    "junit": junit_reporter,
    "markdown": markdown_reporter,
    "github": github_reporter,
    **EXPORTERS,
}


def reporter_for(
    spec: str, *, out: Writer | None = None, env: Mapping[str, str] | None = None, strict_export: bool = False
) -> Reporter:
    """``json`` or ``json=path/to/report.json``. Exporters (``langfuse``, ``braintrust``, ``langsmith``, ``phoenix``,
    ``otel``) read their keys from ``env``; ``strict_export`` makes a failed export raise ``evals.export_failed``."""
    name, eq, path = spec.partition("=")
    name = name.strip()
    make = REPORTERS.get(name)
    if make is None:
        hint = did_you_mean(name, REPORTERS)
        raise ConfigError(
            "evals.config_invalid",
            f'unknown reporter "{name}"; built in: {", ".join(REPORTERS)}'
            + (f'. Did you mean "{hint}"?' if hint else ""),
        )
    if name in EXPORTERS:
        return make(out=out, env=env, strict=strict_export)
    return make(out=out, env=env, path=path.strip() if eq else None)


class _Combined(BaseReporter):
    def __init__(self, reporters: Sequence[object]) -> None:
        self.reporters = list(reporters)
        self.name = "+".join(str(getattr(r, "name", "?")) for r in reporters)

    def _each(self, hook: str, arg: object) -> None:
        for r in self.reporters:
            fn = getattr(r, hook, None)
            if callable(fn):
                fn(arg)

    def on_run_start(self, info: RunStartInfo) -> None:
        self._each("on_run_start", info)

    def on_case_done(self, verdict: Verdict) -> None:
        self._each("on_case_done", verdict)

    def on_run_end(self, report: Report) -> None:
        self._each("on_run_end", report)


def combine_reporters(reporters: Sequence[object]) -> Reporter:
    """Call every reporter's hooks in order. Reporters may implement any subset of the hooks."""
    return _Combined(reporters)
