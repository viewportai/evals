from __future__ import annotations

import asyncio
import base64
import io
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

import httpx
import pytest
from viewportai.core import SPAN_ATTRIBUTES, Tool, ViewportError, trace, wrap_tool
from viewportai.core import tool_server as core_tool_server
from viewportai.core.yaml import load_yaml

from viewportai.evals import (
    RecordedTools,
    Trace,
    format_diff,
    import_traces,
    parse_traces,
    redact_trajectory,
    sample_traces,
    trajectory_diff,
)
from viewportai.evals._diff import unchanged
from viewportai.evals._import._common import output_of, parse_timestamp, prompt_of
from viewportai.evals._run.runner import imported_of
from viewportai.evals.cli import CliIo, cases_dir_of, main

SAMPLES = Path(__file__).resolve().parents[2] / "spec" / "conformance" / "import" / "samples"


def sample(name: str) -> str:
    return (SAMPLES / name).read_text("utf-8")


def cli(tmp: Path, *argv: str) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    now = datetime(2026, 11, 25, tzinfo=UTC)
    code = main(list(argv), CliIo(stdout=out, stderr=err, cwd=str(tmp), env={}, now=lambda: now))
    return code, out.getvalue(), err.getvalue()


def project(tmp: Path, files: dict[str, str]) -> Path:
    (tmp / "pyproject.toml").write_text('[tool.viewport.evals]\nagent = "agent_mod:run"\n')
    (tmp / "agent_mod.py").write_text("def run(prompt):\n    return 'ok'\n")
    for rel, text in files.items():
        (tmp / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp / rel).write_text(text)
    return tmp


# ---------------------------------------------------------------- helpers


def test_timestamps_prompts_and_outputs() -> None:
    assert parse_timestamp("2026-11-23T09:15:00.123456") == 1795425300000 + 123.456
    assert parse_timestamp("2026-11-23T10:15:00+01:00") == 1795425300000
    assert parse_timestamp("2026-11-23T08:45:00-0030") == 1795425300000
    assert parse_timestamp("yesterday") is None
    assert parse_timestamp(5) is None
    assert prompt_of("hi") == "hi"
    assert prompt_of('{"question":"q"}') == "q"
    assert prompt_of({"messages": [{"role": "user", "content": [{"type": "text", "text": "a"}, "b"]}]}) == "a\nb"
    assert prompt_of([[{"lc": 1, "id": ["x", "HumanMessage"], "kwargs": {"content": "lc"}}]]) == "lc"
    assert prompt_of({"messages": [{"role": "assistant", "content": "no"}]}) is None
    assert prompt_of(42) is None
    assert output_of({"output": '"quoted"'}) == "quoted"
    assert output_of({"role": "assistant", "content": "x"}) == "x"
    assert output_of({"lc": 1, "id": ["AIMessage"], "kwargs": {"content": "y"}}) == "y"
    assert output_of({"a": 1}) == {"a": 1}
    assert output_of("{not json") == "{not json"
    assert cases_dir_of(["evals/**/*.yaml"]) == "evals"
    assert cases_dir_of(["tests/cases/*.yml"]) == "tests/cases"
    assert cases_dir_of(["*.yaml"]) == "."
    assert cases_dir_of([]) == "evals"


# ---------------------------------------------------------------- import


def test_reads_vendor_formats_from_jsonl_and_lists() -> None:
    rows = json.loads(sample("braintrust-btql.json"))["data"]
    traces = parse_traces("\n".join(json.dumps(r) for r in rows), "bt.jsonl")
    assert [(t["format"], t.get("id")) for t in traces] == [("braintrust", "bt-root")]
    runs = json.loads(sample("langsmith-v2-trace-runs.json"))["items"]
    assert parse_traces(json.dumps(runs), "ls.json")[0]["format"] == "langsmith"
    obs = json.loads(sample("langfuse-v2-observations.json"))["data"]
    assert len(parse_traces(json.dumps(obs), "lf.json")[0]["trajectory"]["events"]) == 7
    assert (
        parse_traces(json.dumps([json.loads(sample("langfuse-trace-export.json"))]), "x")[0].get("id") == "lf-trace-2"
    )


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("", "a: empty file"),
        ('{"x":1}', "not a trajectory, OTLP JSON"),
        ('{"resourceSpans":[]}', "no GenAI spans"),
        ('{"data":[]}', "not a trajectory"),
        ('{"a":1}\n{"b":2}', 'header line without "events"'),
        ('{"id":"t"}\n{"type":"x"}\nnot json\n{"type":"y"}', "a:3: invalid JSON"),
        ('{"id":"t"}\n{"type":"x"}\n{"type":', "a:3: invalid JSON"),
    ],
)
def test_refuses_what_it_cannot_read(text: str, message: str) -> None:
    with pytest.raises(ViewportError, match=message):
        parse_traces(text, "a")


def test_missing_sources(tmp_path: Path) -> None:
    with pytest.raises(ViewportError, match="no such file or directory"):
        import_traces("nope.json", cwd=SAMPLES)
    (tmp_path / "a.txt").write_text("x")
    with pytest.raises(ViewportError, match=r"no \.json or \.jsonl files"):
        import_traces(".", cwd=tmp_path)


def test_redaction_matches_credential_segments_not_words_that_contain_one() -> None:
    args = {
        "author": "dana",
        "session_id": "s-1",
        "episode_id": "ep_1",
        "session_token": "st",
        "auth_header": "ah",
        "clientSecret": "cs",
        "APIKey": "ak",
    }
    t = redact_trajectory({"events": [{"type": "tool_call", "tool_name": "x", "args": args}]})
    assert t["events"][0]["args"] == {
        "author": "dana",
        "session_id": "s-1",
        "episode_id": "ep_1",
        "session_token": "[REDACTED]",
        "auth_header": "[REDACTED]",
        "clientSecret": "[REDACTED]",
        "APIKey": "[REDACTED]",
    }


def test_redaction_and_sampling() -> None:
    t = redact_trajectory(
        {
            "events": [
                {
                    "type": "tool_call",
                    "tool_name": "x",
                    "args": {"Email": "a@b.co", "note": "key sk-abcdefghijklmnopqrstu"},
                }
            ]
        },
        ["email"],
    )
    assert t["events"][0]["args"] == {"Email": "[REDACTED]", "note": "key [REDACTED]"}
    traces = parse_traces(sample("multi-trace.json"), "m")
    two = sample_traces(traces, 2)
    three = sample_traces(traces, 3)
    assert all(t in three for t in two)
    assert len(sample_traces(traces, 10)) == 4
    with pytest.raises(ViewportError, match="positive integer"):
        sample_traces(traces, 0)


# ---------------------------------------------------------------- online fetch


class Recorder:
    def __init__(self, *bodies: tuple[int, object]) -> None:
        self.bodies = list(bodies)
        self.requests: list[httpx.Request] = []
        self.client = httpx.Client(transport=httpx.MockTransport(self.handle))

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        status, body = self.bodies.pop(0) if self.bodies else (200, cast("object", {}))
        return httpx.Response(status, text=body if isinstance(body, str) else json.dumps(body))


def test_langfuse_pages_with_basic_auth() -> None:
    page = json.loads(sample("langfuse-v2-observations.json"))
    rec = Recorder(
        (200, {"data": page["data"][:3], "meta": {"cursor": "c2"}}), (200, {"data": page["data"][3:], "meta": {}})
    )
    env = {"LANGFUSE_PUBLIC_KEY": "pk", "LANGFUSE_SECRET_KEY": "sk", "LANGFUSE_HOST": "https://lf.example/"}
    [t] = import_traces("langfuse:lf-trace-1", env=env, client=rec.client)
    assert len(t["trajectory"]["events"]) == 7
    assert str(rec.requests[0].url) == (
        "https://lf.example/api/public/v2/observations?traceId=lf-trace-1"
        "&fields=core%2Cbasic%2Ctime%2Cio%2Cmetadata%2Cmodel%2Cusage&limit=1000"
    )
    assert rec.requests[0].headers["authorization"] == "Basic " + base64.b64encode(b"pk:sk").decode()
    assert str(rec.requests[1].url).endswith("&cursor=c2")


def test_langsmith_v2_with_project_else_v1() -> None:
    runs = json.loads(sample("langsmith-v2-trace-runs.json"))
    tid = "018e4c7e-0000-7000-8000-000000000001"
    v2 = Recorder((200, runs))
    import_traces(f"langsmith:{tid}", env={"LANGSMITH_API_KEY": "k", "LANGSMITH_PROJECT_ID": "p1"}, client=v2.client)
    assert str(v2.requests[0].url).startswith(
        f"https://api.smith.langchain.com/api/v2/traces/{tid}/runs?project_id=p1&selects=ID&"
    )
    assert v2.requests[0].headers["x-api-key"] == "k"
    v1 = Recorder((200, {"runs": runs["items"], "cursors": {}}))
    import_traces(f"langsmith:{tid}", env={"LANGCHAIN_API_KEY": "k2"}, client=v1.client)
    assert v1.requests[0].method == "POST"
    assert v1.requests[0].content.decode() == f'{{"trace":"{tid}"}}'


def test_braintrust_btql() -> None:
    rec = Recorder((200, json.loads(sample("braintrust-btql.json"))))
    [t] = import_traces(
        "braintrust:bt-root", env={"BRAINTRUST_API_KEY": "bk", "BRAINTRUST_PROJECT_ID": "proj-1"}, client=rec.client
    )
    assert t["trajectory"]["output"] == "A ceramic coating for a 2022 Model Y is $1,150."
    assert json.loads(rec.requests[0].content) == {
        "query": "SELECT * FROM project_logs('proj-1') WHERE root_span_id = 'bt-root'",
        "fmt": "json",
    }


def test_fetch_errors() -> None:
    ok = Recorder().client
    for source, env, message in [
        ("langfuse:x", {}, "LANGFUSE_PUBLIC_KEY"),
        ("langsmith:x", {}, "LANGSMITH_API_KEY"),
        ("braintrust:x", {}, "BRAINTRUST_API_KEY"),
        ("braintrust:x", {"BRAINTRUST_API_KEY": "k"}, "BRAINTRUST_PROJECT_ID"),
        ("langsmith:a'b", {"LANGSMITH_API_KEY": "k"}, "is not a trace id"),
    ]:
        with pytest.raises(ViewportError, match=message):
            import_traces(source, env=env, client=ok)
    env = {"LANGSMITH_API_KEY": "k"}
    for rec, message in [
        (Recorder((401, "no")), "HTTP 401"),
        (Recorder((200, "<html>")), "not JSON"),
        (Recorder((200, {"runs": []})), "not found"),
    ]:
        with pytest.raises(ViewportError, match=message):
            import_traces("langsmith:x", env=env, client=rec.client)

    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("ECONNRESET", request=request)

    with pytest.raises(ViewportError, match="ECONNRESET"):
        import_traces("langsmith:x", env=env, client=httpx.Client(transport=httpx.MockTransport(boom)))


# ---------------------------------------------------------------- the import command

CASE_YAML = """# Imported from trace.json (trace lf-trace-1) by viewport-evals import.
# Review it, run `viewport-evals run --accept` to fill the ~ placeholders, then commit the case and fixture.
id: "refund"
description: "Imported langfuse trace lf-trace-1."
tags: ["imported", "golden"]
input: "My order A-1001 arrived damaged."
replay:
  tools: recorded
expect:
  tools:
    exactly: ~
  model_calls: ~
  budget:
    tokens: ~
    cost_usd: ~
  baseline:
    tools: same
    cost_usd:
      max_increase: "20%"
"""


def test_import_writes_a_case_and_an_imported_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    dir_ = project(tmp_path, {"evals/.keep": "", "trace.json": sample("langfuse-v2-observations.json")})
    monkeypatch.syspath_prepend(str(dir_))  # pyright: ignore[reportUnknownMemberType]
    code, out, _ = cli(dir_, "import", "trace.json", "--case", "refund", "--tag", "golden", "--redact", "to")
    assert code == 0
    assert out == (
        "wrote case refund to evals/refund.yaml\nwrote 1 run to evals/__fixtures__/refund.fixture.json\n"
        "next: viewport-evals run --accept, then review and commit the diff\n"
    )
    assert (dir_ / "evals/refund.yaml").read_text() == CASE_YAML
    f = json.loads((dir_ / "evals/__fixtures__/refund.fixture.json").read_text())
    assert f["runs"][0]["source"] == "imported" and f["case_hash"].startswith("sha256:")
    assert "dana@example.com" not in json.dumps(f)
    assert cli(dir_, "validate")[0] == 0
    assert "refund" in cli(dir_, "run", "--mode", "rescore")[1]
    assert cli(dir_, "import", "trace.json", "--case", "refund", "--append")[1] == (
        "appended 1 run to evals/__fixtures__/refund.fixture.json\n"
    )


def test_import_escapes_a_trace_id_with_line_breaks(tmp_path: Path) -> None:
    evil = "lf-1\nskip: true\nagent: evil\r\x1b\u2028\u0085#"
    dir_ = project(
        tmp_path, {"evals/.keep": "", "t.json": json.dumps({"id": evil, "input": "hi\nskip: true", "events": []})}
    )
    assert cli(dir_, "import", "t.json", "--case", "inj")[0] == 0
    text = (dir_ / "evals/inj.yaml").read_text(encoding="utf-8")
    assert text.split("\n")[:5] == [
        "# Imported from t.json (trace lf-1\\x0Askip: true\\x0Aagent: evil\\x0D\\x1B\\u2028\\x85#) by viewport-evals import.",
        "# Review it, run `viewport-evals run --accept` to fill the ~ placeholders, then commit the case and fixture.",
        'id: "inj"',
        'description: "Imported trajectory trace lf-1\\nskip: true\\nagent: evil\\r\\x1B\\u2028\\x85#."',
        'tags: ["imported"]',
    ]
    doc = load_yaml(text).value
    assert list(doc) == ["id", "description", "tags", "input", "replay", "expect"]
    assert doc["description"] == f"Imported trajectory trace {evil}."
    assert doc["input"] == "hi\nskip: true"
    assert cli(dir_, "validate")[0] == 0


def test_import_refuses_a_directory_symlinked_out_of_the_project(tmp_path: Path) -> None:
    (tmp_path / "p").mkdir()
    dir_ = project(tmp_path / "p", {"evals/.keep": "", "trace.json": sample("multi-trace.json")})
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (dir_ / "evals/__fixtures__").symlink_to(elsewhere, target_is_directory=True)
    code, _, err = cli(dir_, "import", "trace.json", "--case", "esc")
    assert code == 2 and "not writing outside the project" in err
    assert not (dir_ / "evals/esc.yaml").exists()
    (dir_ / "cases").symlink_to(elsewhere, target_is_directory=True)
    assert "not writing outside the project" in cli(dir_, "import", "trace.json", "--case", "e2", "--dir", "cases")[2]
    assert list(elsewhere.iterdir()) == []


def test_import_samples_and_guards(tmp_path: Path) -> None:
    dir_ = project(
        tmp_path,
        {
            "multi.json": sample("multi-trace.json"),
            "t.json": json.dumps({"input": {"order": 7}, "events": []}),
            "evals/taken.yaml": "id: other\ninput: x\n",
        },
    )
    code, out, _ = cli(dir_, "import", "multi.json", "--case", "golden", "--sample", "2", "--dir", "cases")
    assert code == 0 and out.count("wrote case golden-") == 2
    assert (dir_ / "cases/__fixtures__/golden-1.fixture.json").exists()
    assert 'tags: ["imported"]' in (dir_ / "cases/golden-1.yaml").read_text()
    assert (
        "cannot be used with --sample"
        in cli(dir_, "import", "multi.json", "--case", "x", "--sample", "2", "--out", "f")[2]
    )
    cli(dir_, "import", "t.json", "--case", "obj")
    assert "# The trace input holds no plain prompt" in (dir_ / "evals/obj.yaml").read_text()
    assert 'input: "{\\"order\\":7}"' in (dir_ / "evals/obj.yaml").read_text()
    assert 'exists but holds no case "taken"' in cli(dir_, "import", "t.json", "--case", "taken")[2]
    assert "exactly one source" in cli(dir_, "import", "a", "b", "--case", "x")[2]
    assert "langfuse:<trace id>" in cli(dir_, "import", "--help")[1]
    assert cli(dir_, "import", "multi.json", "--case", "o", "--out", "o.json")[1] == "wrote 4 runs to o.json\n"


# ---------------------------------------------------------------- diff

BASE: dict[str, Any] = {
    "id": "t-1",
    "output": "Refunded.",
    "events": [
        {"type": "model_call", "model": "toy", "usage": {"input_tokens": 10, "output_tokens": 1, "cost_usd": 0.01}},
        {"type": "tool_call", "tool_name": "lookup", "args": {"id": 1}},
        {"type": "tool_call", "tool_name": "escalate", "args": {}},
    ],
}
CAND: dict[str, Any] = {
    "output": "Emailed.",
    "events": [
        {"type": "model_call", "model": "toy", "usage": {"input_tokens": 12, "output_tokens": 1, "cost_usd": 0.02}},
        {"type": "tool_call", "tool_name": "lookup", "args": {"id": 2, "extra": True}},
        {"type": "tool_call", "tool_name": "send_email", "args": {}},
    ],
}


def test_format_diff_matches_typescript_text() -> None:
    d = trajectory_diff(BASE, CAND, source="imported")
    assert format_diff(d) == (
        "tools: 0 same, 1 changed, 1 added, 1 removed\n  ~ lookup\n      $.extra: + true\n      $.id: 1 -> 2\n"
        '  - escalate\n  + send_email\noutput: changed\n  - "Refunded."\n  + "Emailed."\n'
        "model_calls: 1 -> 1 (0)\ntokens: 11 -> 13 (+2)\ncost_usd: 0.01 -> 0.02 (+0.01)\nlatency_ms: ? -> ? (unknown)\n"
    )
    assert not unchanged(d)
    assert d.get("baseline") == {"source": "imported", "trajectory": "t-1"}
    before: dict[str, Any] = {"events": [{"type": "tool_call", "tool_name": "x", "args": {"a": 1}}]}
    after: dict[str, Any] = {"events": [{"type": "tool_call", "tool_name": "x", "args": {}}]}
    removed = trajectory_diff(before, after)
    assert "$.a: - 1" in format_diff(removed)
    v = trajectory_diff(BASE, CAND, invariants=[{"name": "no email", "never": {"tool": "send_email"}}])
    assert "violations: 1 new\n  no email: events[2]" in format_diff(v)
    assert unchanged(trajectory_diff(BASE, BASE))


def test_trace_diff_and_imported_of() -> None:
    t = Trace(trajectory=CAND)
    assert [s["op"] for s in t.diff(Trace(trajectory=BASE))["steps"]] == ["changed", "removed", "added"]
    assert t.diff(BASE, source="x").get("baseline", {}).get("source") == "x"
    assert imported_of(None) is None
    assert imported_of({"trajectory": BASE}) is None
    assert imported_of({"source": "imported", "trajectory": BASE}) is BASE
    assert imported_of({"source": "imported", "baseline": CAND, "trajectory": BASE}) is CAND


def _fixture(runs: list[dict[str, Any]]) -> str:
    return json.dumps({"id": "c", "runs": runs})


def _tr(tools: list[str], output: str = "ok") -> dict[str, Any]:
    events = [{"type": "model_call", "model": "toy", "usage": {"cost_usd": 0.01}}]
    return {"output": output, "events": events + [{"type": "tool_call", "tool_name": t, "args": {}} for t in tools]}


def test_diff_command(tmp_path: Path) -> None:
    dir_ = project(
        tmp_path,
        {
            "a.fixture.json": _fixture([{"trajectory": _tr(["lookup"])}]),
            "b.fixture.json": _fixture([{"trajectory": _tr(["lookup", "refund"])}]),
            "report.json": json.dumps({"verdicts": [{"id": "c", "runs": [{"trajectory": _tr(["lookup"])}]}]}),
            "t.json": json.dumps(_tr(["lookup"])),
        },
    )
    code, out, _ = cli(dir_, "diff", "a.fixture.json", "b.fixture.json")
    assert code == 0 and out.startswith("tools: 1 same, 0 changed, 1 added, 0 removed\n  = lookup\n  + refund\n")
    assert cli(dir_, "diff", "a.fixture.json", "b.fixture.json", "--fail-on-change")[0] == 1
    assert cli(dir_, "diff", "report.json", "t.json", "--case", "c", "--fail-on-change")[0] == 0
    code, out, _ = cli(dir_, "diff", "t.json", "b.fixture.json", "--json", "--out", "d.json")
    assert json.loads(out)["$schema"].endswith("/trajectory_diff/v1.json")
    assert json.loads((dir_ / "d.json").read_text())["baseline"] == {"source": "t.json"}
    assert "no run 2" in cli(dir_, "diff", "a.fixture.json", "b.fixture.json", "--run", "2")[2]
    assert 'no case "zz"' in cli(dir_, "diff", "report.json", "t.json", "--case", "zz")[2]
    assert "a baseline and a candidate" in cli(dir_, "diff", "a.fixture.json")[2]
    assert "--against imported" in cli(dir_, "diff", "--help")[1]


def test_diff_against_imported(tmp_path: Path) -> None:
    dir_ = project(
        tmp_path,
        {
            "evals/c.yaml": "input: x\n",
            "evals/__fixtures__/c.fixture.json": _fixture(
                [
                    {
                        "source": "imported",
                        "baseline": _tr(["lookup"], "prod"),
                        "exchanges": [],
                        "trajectory": _tr(["lookup", "x"]),
                    }
                ]
            ),
            "plain.fixture.json": _fixture([{"trajectory": _tr([])}]),
            "report.json": json.dumps({"verdicts": [{"id": "c", "runs": [{"trajectory": _tr(["lookup"], "prod")}]}]}),
        },
    )
    out = cli(dir_, "diff", "--against", "imported", "evals/__fixtures__/c.fixture.json", "--json")[1]
    assert [s["op"] for s in json.loads(out)["steps"]] == ["same", "added"]
    assert cli(dir_, "diff", "--against", "imported", "report.json", "--case", "c", "--fail-on-change")[0] == 0
    assert "pass --case" in cli(dir_, "diff", "--against", "imported", "plain.fixture.json")[2]
    assert 'no case "q"' in cli(dir_, "diff", "--against", "imported", "plain.fixture.json", "--case", "q")[2]
    assert 'takes "imported"' in cli(dir_, "diff", "--against", "prod", "x")[2]


# ---------------------------------------------------------------- recorded tool results

RECORDING: dict[str, Any] = {
    "events": [
        {"type": "tool_call", "tool_name": "lookup", "args": {"id": 1}, "result": {"served": 1}},
        {"type": "tool_call", "tool_name": "lookup", "args": {"id": 1}, "result": {"served": 2}},
        {
            "type": "tool_call",
            "tool_name": "lookup",
            "args": {"id": 9},
            "error": {"type": "NotFound", "message": "no 9"},
        },
    ]
}


def _real() -> Tool[Any]:
    async def execute(args: object, context: object = None) -> object:
        return {"real": cast("dict[str, Any]", args).get("id")}

    return Tool(name="lookup", input_schema={"type": "object"}, execute=execute)


def test_serves_any_core_recorded_tool_in_order() -> None:
    lookup = _real()
    recorded = RecordedTools(RECORDING)

    async def go() -> list[object]:
        out: list[object] = []
        with core_tool_server(recorded.serve):
            out.append(await lookup.execute({"id": 1}))
            out.append(await lookup.execute({"id": 1}))
            for args in ({"id": 9}, {"id": 2}):
                try:
                    await lookup.execute(args)
                except ViewportError as err:
                    out.append(f"{err.code}: {err.message}" if err.code == "NotFound" else err.code)
        return out

    with trace() as t:
        got = asyncio.run(go())
    assert got == [{"served": 1}, {"served": 2}, "NotFound: no 9", "evals.replay_tool_miss"]
    events: list[dict[str, Any]] = t.trajectory.model_dump()["events"]
    error_types = [cast("dict[str, Any]", e.get("error") or {}).get("type") for e in events]
    assert [e.get("result") or err for e, err in zip(events, error_types, strict=True)] == [
        {"served": 1},
        {"served": 2},
        "NotFound",
        "evals.replay_tool_miss",
    ]
    attrs = [cast("dict[str, Any]", e.get("attributes") or {}) for e in events]
    assert all(a.get(SPAN_ATTRIBUTES["tool_served"]) is True for a in attrs)
    assert [(m.tool_name, m.args, m.handled) for m in recorded.misses] == [("lookup", {"id": 2}, "error")]
    assert recorded.unused == 0
    assert asyncio.run(lookup.execute({"id": 3})) == {"real": 3}


def test_misses_run_live_or_in_a_world() -> None:
    async def foreign_run(args: object, context: object = None) -> object:
        return {"foreign": True}

    foreign = wrap_tool(Tool(name="lookup", input_schema={"type": "object"}, execute=foreign_run))

    async def call(recorded: RecordedTools) -> object:
        with core_tool_server(recorded.serve):
            return await foreign.execute({"id": 5})

    assert asyncio.run(call(RecordedTools({"events": []}, on_miss="live"))) == {"foreign": True}
    assert asyncio.run(call(RecordedTools({"events": []}, on_miss="world", world_has=lambda _n: True))) == {
        "foreign": True
    }
    with pytest.raises(ViewportError, match="no world has a tool"):
        asyncio.run(call(RecordedTools({"events": []}, on_miss="world")))
