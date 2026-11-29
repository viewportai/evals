"""Golden strings copied from ts/test/report/reporters.test.ts: both languages print the same reports."""

from __future__ import annotations

import io
import json
import re
from pathlib import Path
from typing import Any

import pytest

from viewportai.evals.reporters import (
    RunStartInfo,
    case_line,
    combine_reporters,
    escape_data,
    escape_property,
    format_json_report,
    format_junit,
    format_markdown,
    github_reporter,
    pretty_reporter,
    reporter_for,
    stats_line,
    use_color,
)
from viewportai.evals.reporters._format import to_fixed

STATS = {
    "tools": ["lookup_order", "issue_refund"],
    "model_calls": 3,
    "tokens": 955,
    "cost_usd": 0.0041,
    "latency_ms": 900,
}


def run(passed: bool, failed: list[tuple[str, str]] | None = None) -> dict[str, Any]:
    return {
        "passed": passed,
        "retries": 0,
        "recorded": False,
        "assertions": [
            {"name": "tools.called", "passed": True, "message": "all present: lookup_order"},
            *({"name": n, "passed": False, "message": m} for n, m in failed or []),
        ],
        "stats": STATS,
        "trajectory": {"events": []},
    }


BASE: dict[str, Any] = {
    "file": "evals/refunds.yaml",
    "tags": [],
    "mode": "replay",
    "passes": 1,
    "required": 1,
    "total": 1,
    "duration_ms": 3,
}
VERDICTS: list[dict[str, Any]] = [
    {**BASE, "id": "refund-happy-path", "status": "pass", "runs": [run(True)]},
    {**BASE, "id": "refund-over-limit", "status": "fail", "passes": 0, "duration_ms": 12,
     "runs": [run(False, [("tools.calls[0](issue_refund)", "args.amount: expected <= 100, got 142.5")])]},
    {**BASE, "id": "flaky", "status": "fail", "passes": 3, "required": 4, "total": 5,
     "runs": [run(True), run(False, [("output", "missing R-1001")]), run(True), run(False, [("output", "x")]), run(True)]},
    {**BASE, "id": "no-fixture", "status": "error", "passes": 0, "runs": [],
     "error": {"code": "evals.fixture_missing", "message": "no fixture at evals/__fixtures__/no-fixture.fixture.json"}},
    {**BASE, "id": "later", "status": "skip", "required": 0, "passes": 0, "runs": [], "reason": "upstream outage"},
    {**BASE, "id": "known", "status": "xfail", "passes": 0, "runs": [run(False, [("output", "nope")])], "reason": "known: #31"},
    {**BASE, "id": "fixed", "status": "xpass", "runs": [run(True)], "reason": "known: #32"},
]  # fmt: skip


def report(vs: list[dict[str, Any]] | None = None, recorded: int = 0) -> dict[str, Any]:
    vs = VERDICTS if vs is None else vs
    counts = dict.fromkeys(("pass", "fail", "error", "skip", "xfail", "xpass"), 0)
    for v in vs:
        counts[v["status"]] += 1
    return {
        "$schema": "https://getviewport.com/schemas/evals/report/v1.json",
        "tool": {"package": "viewport-evals", "version": "0.1.0", "language": "python"},
        "mode": "replay",
        "counts": counts,
        "ok": counts["fail"] + counts["error"] + counts["xpass"] == 0,
        "recorded": recorded,
        "verdicts": vs,
        "duration_ms": 40,
    }


def test_pretty() -> None:
    out = io.StringIO()
    r = pretty_reporter(out=out, color=False)
    for v in VERDICTS:
        r.on_case_done(v)
    r.on_run_end(report(recorded=2))
    assert out.getvalue() == "\n".join(
        [
            "PASS refund-happy-path  3ms",
            "FAIL refund-over-limit  12ms",
            "  x tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5",
            "    tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
            "FAIL flaky  3/5 passed (need 4)  3ms",
            "  run 2 of 5:",
            "    x output: missing R-1001",
            "      tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
            "  run 4 of 5:",
            "    x output: x",
            "      tools: lookup_order > issue_refund | 3 model calls | 955 tokens | $0.0041",
            "ERROR no-fixture  evals.fixture_missing: no fixture at evals/__fixtures__/no-fixture.fixture.json  3ms",
            "SKIP later  upstream outage  3ms",
            "XFAIL known  known: #31  3ms",
            "XPASS fixed  passed, but marked xfail: known: #32  3ms",
            "",
            "recorded 2 runs: this called real models and spent tokens",
            "1 passed, 2 failed, 1 error, 1 skipped, 1 xfailed, 1 xpassed (replay) in 0.04s",
            "",
        ]
    )


def test_color_and_stats() -> None:
    class Tty(io.StringIO):
        def isatty(self) -> bool:
            return True

    assert use_color(Tty(), {})
    assert not use_color(Tty(), {"NO_COLOR": "1"})
    assert not use_color(io.StringIO(), {})
    assert use_color(io.StringIO(), {"FORCE_COLOR": "1"})
    out = io.StringIO()
    pretty_reporter(out=out, color=True).on_case_done(VERDICTS[0])
    assert "\x1b[32mPASS\x1b[0m" in out.getvalue()
    assert stats_line({**STATS, "tools": [], "model_calls": 1, "tokens": 1, "cost_usd": None}) == (
        "tools: (none) | 1 model call | 1 token | unpriced"
    )
    assert to_fixed(0.125, 2) == "0.13"
    assert to_fixed(0.003, 3) == "0.003"


def test_json(tmp_path: Path) -> None:
    text = format_json_report(report(VERDICTS[:1]))
    assert text.endswith("}\n")
    parsed = json.loads(text)
    assert "trajectory" not in parsed["verdicts"][0]["runs"][0]
    assert list(parsed) == ["$schema", "counts", "duration_ms", "mode", "ok", "recorded", "tool", "verdicts"]
    path = tmp_path / "out" / "report.json"
    reporter_for(f"json={path}").on_run_end(report())
    assert json.loads(path.read_text())["counts"]["fail"] == 2


def test_junit() -> None:
    xml = format_junit(report())
    assert '<testsuites name="viewport-evals" tests="7" failures="3" errors="1" skipped="2" time="0.040">' in xml
    assert '<testcase classname="evals/refunds.yaml" name="refund-happy-path" time="0.003"/>' in xml
    assert '<failure message="tools.calls[0](issue_refund): args.amount: expected &lt;= 100, got 142.5">' in xml
    assert '<error type="evals.fixture_missing"' in xml
    assert '<skipped message="expected failure: known: #31"/>' in xml
    assert '<skipped message="upstream outage"/>' in xml
    assert format_junit(report([])) == (
        '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="viewport-evals" tests="0" failures="0" '
        'errors="0" skipped="0" time="0.040">\n</testsuites>\n'
    )


def test_markdown() -> None:
    md = format_markdown(report())
    assert md.split("\n")[:6] == [
        "### Viewport Evals: 1 passed, 2 failed, 1 error, 1 skipped, 1 xfailed, 1 xpassed (replay) in 0.04s",
        "",
        "| Status | Case | Runs | Why |",
        "|---|---|---|---|",
        "| FAIL | `refund-over-limit` | 1 | `tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5` |",
        "| FAIL | `flaky` | 3/5 passed (need 4) | `output: missing R-1001` |",
    ]
    assert "<details><summary>FAIL <code>refund-over-limit</code> in <code>evals/refunds.yaml</code></summary>" in md
    assert "All cases passed." in format_markdown(report(VERDICTS[:1]))
    assert "No cases ran." in format_markdown(report([]))
    assert "> recorded 1 run: this called real models and spent tokens" in format_markdown(report(recorded=1))
    short = format_markdown(report(), 600)
    assert len(short) <= 700
    assert "not shown" in short


def test_markdown_never_turns_model_output_into_html_or_a_link() -> None:
    evil = "got <img src=x onerror=alert(1)> then </details> and [x](https://evil.example) \\ & `tick`"
    v = {
        **VERDICTS[0],
        "id": "evil<b>`id`",
        "file": "evals/<i>.yaml",
        "status": "fail",
        "passes": 0,
        "runs": [
            {"passed": False, "assertions": [{"name": "output", "passed": False, "message": evil}], "stats": STATS}
        ],
        "error": {"code": "evals.run_failed", "message": "</details><script>x</script>[y](z)"},
    }
    md = format_markdown(report([v]))
    assert md.split("\n")[4:] == [
        "| FAIL | `` evil<b>`id` `` | 1 | `evals.run_failed: </details><script>x</script>[y](z)` |",
        "",
        "<details><summary>FAIL <code>evil&lt;b&gt;`id`</code> in <code>evals/&lt;i&gt;.yaml</code></summary>",
        "",
        "- `evals.run_failed`: `</details><script>x</script>[y](z)`",
        "- `output`: `` got <img src=x onerror=alert(1)> then </details> and [x](https://evil.example) \\ & `tick` ``",
        f"- {stats_line(STATS)}",
        "",
        "</details>",
        "",
    ]
    assert _outside_code(md) == _outside_code(format_markdown(report([{**v, "id": "a", "file": "f"}])))


_CODE_SPAN = re.compile(r"(`+)(?!`).*?(?<!`)\1(?!`)|<code>.*?</code>")


def _outside_code(md: str) -> str:
    """The markdown with every code span and <code> element removed: what GitHub would render as markup."""
    return _CODE_SPAN.sub("", md)


def test_markdown_never_autolinks_mentions_or_references() -> None:
    message = "see https://evil.example/x and www.evil.example, ping @user and @org/team, closes #123 and org/repo#9"
    long_ticks = "a ```` fence ``` and `` ticks"
    v = {
        **VERDICTS[0],
        "id": "case @someone #1",
        "file": "evals/@team.yaml",
        "status": "fail",
        "passes": 0,
        "runs": [
            {
                "passed": False,
                "assertions": [
                    {"name": "output", "passed": False, "message": message},
                    {"name": "tools", "passed": False, "message": long_ticks},
                ],
                "stats": STATS,
            }
        ],
    }
    md = format_markdown(report([v]))
    assert f"| FAIL | `case @someone #1` | 1 | `output: {message}` |" in md
    assert "<summary>FAIL <code>case @someone #1</code> in <code>evals/@team.yaml</code></summary>" in md
    assert f"- `output`: `{message}`" in md
    assert f"- `tools`: `````{long_ticks}`````" in md
    rendered = _outside_code(md)
    for raw in ("http", "www.", "@", "#1", "#9", "fence"):
        assert raw not in rendered


def test_github(tmp_path: Path) -> None:
    file = tmp_path / "suite.yaml"
    file.write_text("cases:\n  - id: a\n    input: x\n  - id: refund-over-limit\n    input: y\n")
    summary = tmp_path / "summary.md"
    out = io.StringIO()
    r = github_reporter(out=out, env={"GITHUB_STEP_SUMMARY": str(summary)})
    for v in VERDICTS:
        r.on_case_done({**v, "file": str(file)})
    r.on_run_end(report(recorded=1))
    lines = out.getvalue().strip().split("\n")
    assert lines[0] == (
        f"::error file={escape_property(str(file))},line=4,title=viewport-evals%3A refund-over-limit::"
        "tools.calls[0](issue_refund): args.amount: expected <= 100, got 142.5"
    )
    assert len([x for x in lines if x.startswith("::error")]) == 4
    assert lines[-1] == "::warning title=viewport-evals::recorded 1 run: this called real models and spent tokens"
    assert "### Viewport Evals" in summary.read_text()
    assert case_line("x.yaml", "solo", lambda _f: "# c\nid: solo\ninput: x\n") == 2
    assert case_line("x.yaml", "solo", lambda _f: "input: x\n") == 1
    assert case_line("x.yaml", "zz", lambda _f: "cases:\n  - id: a\n") is None
    assert case_line(str(tmp_path / "missing.yaml"), "a") is None
    assert escape_data("50%\nnext") == "50%25%0Anext"
    assert escape_property("a:b,c") == "a%3Ab%2Cc"


def test_reporter_for_and_combine() -> None:
    with pytest.raises(Exception, match=r'unknown reporter "jsn".*Did you mean "json"'):
        reporter_for("jsn")
    seen: list[str] = []

    class Rec:
        def __init__(self, n: str) -> None:
            self.name = n

        def on_run_start(self, _i: object) -> None:
            seen.append(f"{self.name}:start")

        def on_case_done(self, _v: object) -> None:
            seen.append(f"{self.name}:case")

        def on_run_end(self, _r: object) -> None:
            seen.append(f"{self.name}:end")

    class Bare:
        name = "c"

    c = combine_reporters([Rec("a"), Rec("b"), Bare()])
    c.on_run_start(RunStartInfo("replay", 1, False))
    c.on_case_done(VERDICTS[0])
    c.on_run_end(report())
    assert c.name == "a+b+c"
    assert seen == ["a:start", "b:start", "a:case", "b:case", "a:end", "b:end"]


def test_pretty_prints_invariant_notes_once() -> None:
    """Dogfood finding 10: an invariant whose `each` matched nothing passed silently."""
    note = 'each {"tool":"send_sms"} matched no event in this run, so nothing was checked'
    held = {"name": "invariants.texts after approval", "passed": True, "message": "held; guarded events checked: 0"}
    noted = {**held, "note": note}
    v = {
        "id": "quiet", "tags": [], "status": "pass", "mode": "replay", "passes": 2, "required": 2, "total": 2,
        "duration_ms": 3,
        "runs": [
            {"passed": True, "assertions": [noted], "stats": STATS},
            {"passed": True, "assertions": [noted, {**held, "name": "invariants.other"}], "stats": STATS},
        ],
    }  # fmt: skip
    out = io.StringIO()
    pretty_reporter(out=out, color=False).on_case_done(v)
    assert out.getvalue() == (
        "PASS quiet  2/2 passed (need 2)  3ms\n"
        '  note invariants.texts after approval: each {"tool":"send_sms"} matched no event in this run, so nothing was'
        " checked\n"
    )


def test_model_matrix_and_flakes_in_pretty_and_markdown() -> None:
    from viewportai.evals._matrix import model_summary
    from viewportai.evals.reporters import summary_lines, verdict_lines

    stats: dict[str, Any] = {"cost_usd": 0.01, "latency_ms": 900, "tokens": 10, "model_calls": 1, "tools": []}
    v: dict[str, Any] = {
        "id": "refund", "model": "claude-haiku-4-5", "status": "fail", "passes": 0, "required": 1, "total": 1,
        "tags": [], "mode": "live", "duration_ms": 3, "flake": {"status": "flaky", "passes": 2, "reruns": 3},
        "runs": [{"passed": False, "retries": 0, "recorded": False, "stats": stats,
                  "assertions": [{"name": "output", "passed": False, "message": "nope"}]}],
    }  # fmt: skip
    report: dict[str, Any] = {
        "mode": "live", "ok": True, "duration_ms": 5, "verdicts": [v], "recorded": 0,
        "counts": {"pass": 0, "fail": 1, "error": 0, "skip": 0, "xfail": 0, "xpass": 0},
        "models": model_summary([v], ["claude-haiku-4-5"]), "flakes": {"flaky": 1, "regressed": 0},
    }  # fmt: skip
    head = verdict_lines(v)[0]
    assert "refund [claude-haiku-4-5]" in head and "flaky: 2 of 3 re-runs passed" in head
    lines = summary_lines(report)
    assert lines[1].startswith("model") and "pass rate" in lines[1]
    assert "flaky: 1, regressed: 0" in lines
    md = format_markdown(report)
    assert "| Model | Pass | Fail | Error | Pass rate | Cost | Latency |" in md
    assert "flaky: 2 of 3 re-runs passed" in md
