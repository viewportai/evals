"""Score exporters: ``langfuse``, ``braintrust``, ``langsmith``, ``phoenix`` and ``otel``. Each verdict and its
assertion scores go to the platform's scores or feedback API. Batched, retried with backoff, never fatal to the run
unless ``strict`` (``--strict-export``). Payloads are byte-identical to TypeScript, pinned by spec/exporters.
No runtime dependency beyond httpx."""

from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

import httpx
from viewportai.core import iso_timestamp, stable_json

from .._errors import ViewportEvalsError
from .._replay.redact import redact_payload
from ._format import Writer, headline

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

Json = dict[str, Any]
SOURCE = "viewport-evals"
BATCH = 100
RETRY_WAITS_MS = (500, 1000)

__all__ = [
    "Score",
    "braintrust_reporter",
    "case_scores",
    "langfuse_reporter",
    "langsmith_reporter",
    "otel_reporter",
    "phoenix_reporter",
    "span_id",
    "trace_id",
    "uuid_of",
]


# ---------------------------------------------------------------- shared model (spec/exporters/README.md)


def _hex(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def trace_id(run_id: str, case_id: str) -> str:
    return _hex(f"{run_id}/{case_id}")[:32]


def span_id(run_id: str, case_id: str) -> str:
    return _hex(f"{run_id}/{case_id}/span")[:16]


def uuid_of(key: str) -> str:
    """A version 8 UUID derived from ``key``: stable, so a re-export overwrites instead of duplicating."""
    h = _hex(key)[:32]
    v = "89ab"[int(h[16], 16) & 3]
    return f"{h[0:8]}-{h[8:12]}-8{h[13:16]}-{v}{h[17:20]}-{h[20:32]}"


@dataclass(frozen=True, slots=True)
class Score:
    name: str
    value: float
    kind: str
    """``boolean`` or ``numeric``."""
    comment: str | None = None


def case_scores(v: Mapping[str, Any]) -> list[Score]:
    """The scores exported for one verdict, in the contract's order."""
    status = v["status"]
    out = [Score("viewport.passed", 1 if status in ("pass", "xfail") else 0, "boolean", headline(dict(v)) or status)]
    runs: list[Mapping[str, Any]] = v.get("runs") or []
    if runs:
        out.append(Score("viewport.pass_rate", v["passes"] / v["total"], "numeric"))
    names: list[str] = []
    for r in runs:
        for a in r["assertions"]:
            if a["name"] not in names:
                names.append(a["name"])
    for name in names:
        found = [a for r in runs for a in r["assertions"] if a["name"] == name]
        passed = sum(1 for a in found if a["passed"])
        failing = next((a for a in found if not a["passed"]), None)
        out.append(Score(name, passed / len(found), "numeric", (failing or found[0])["message"]))
        scores = [a["score"] for a in found if a.get("score") is not None]
        if scores:
            out.append(Score(f"{name}:score", sum(scores) / len(scores), "numeric"))
    return out


@dataclass(frozen=True, slots=True)
class Case:
    """One exported verdict with its derived ids and times."""

    verdict: Mapping[str, Any]
    id: str
    trace_id: str
    span_id: str
    uuid: str
    start_ms: int
    end_ms: int
    input: Any
    output: Any
    error: str | None
    scores: list[Score]


def exported_cases(report: Mapping[str, Any], run_id: str, now_ms: int) -> list[Case]:
    out: list[Case] = []
    for v in report["verdicts"]:
        if v["status"] == "skip":
            continue
        runs: list[Mapping[str, Any]] = v.get("runs") or []
        t: Mapping[str, Any] = (runs[0].get("trajectory") or {}) if runs else {}
        verr: Mapping[str, Any] = v.get("error") or {}
        terr: Mapping[str, Any] = t.get("error") or {}
        err: str | None = verr.get("message") or terr.get("message")
        cid = v["id"]
        out.append(
            Case(
                verdict=v,
                id=cid,
                trace_id=trace_id(run_id, cid),
                span_id=span_id(run_id, cid),
                uuid=uuid_of(f"{run_id}/{cid}"),
                start_ms=now_ms,
                end_ms=now_ms + math.floor((v.get("duration_ms") or 0) + 0.5),
                input=t.get("input"),
                output=t.get("output"),
                error=err,
                scores=case_scores(v),
            )
        )
    return out


def _metadata(c: Case, run_id: str) -> Json:
    v = c.verdict
    meta: Json = {
        "source": SOURCE,
        "run_id": run_id,
        "case_id": c.id,
        "status": v["status"],
        "passes": v["passes"],
        "required": v["required"],
        "total": v["total"],
        "mode": v.get("mode"),
        "file": v.get("file"),
        "tags": list(v.get("tags") or []),
    }
    return {k: x for k, x in meta.items() if x is not None}


def _chunks(items: Sequence[Any]) -> list[Sequence[Any]]:
    return [items[i : i + BATCH] for i in range(0, len(items), BATCH)] or []


# ---------------------------------------------------------------- HTTP with retries


EXPORT_TIMEOUT_MS = 30_000.0
"""Default per-request timeout: a stalled backend must not hang the run."""


@dataclass(slots=True)
class Http:
    base_url: str
    headers: Mapping[str, str]
    transport: httpx.BaseTransport | None = None
    sleep: Callable[[float], None] = time.sleep
    timeout_ms: float = EXPORT_TIMEOUT_MS
    _client: httpx.Client | None = field(default=None, repr=False)

    def post(self, path: str, body: object) -> Any:
        if self._client is None:
            self._client = httpx.Client(timeout=self.timeout_ms / 1000, transport=self.transport)
        # Every string is masked (keys, tokens, URL credentials) before it leaves the process, as fixtures are.
        data = stable_json(redact_payload(body)).encode("utf-8")
        headers = {"content-type": "application/json", **self.headers}
        url = self.base_url.rstrip("/") + path
        last: str = ""
        for attempt in range(len(RETRY_WAITS_MS) + 1):
            try:
                status, content = self._post_once(url, data, headers)
            except httpx.HTTPError as err:
                last = f"{type(err).__name__}: {err}"
            else:
                if status < 300:
                    return json.loads(content) if content else {}
                last = f"HTTP {status}: {content.decode('utf-8', errors='replace')[:200]}"
                if status not in (408, 429) and status < 500:
                    break
            if attempt < len(RETRY_WAITS_MS):
                self.sleep(RETRY_WAITS_MS[attempt] / 1000)
        raise ViewportEvalsError("evals.export_failed", f"POST {path}: {last}")

    def _post_once(self, url: str, data: bytes, headers: Mapping[str, str]) -> tuple[int, bytes]:
        """One attempt under a total deadline of ``timeout_ms``, body included, like the TS exporter's signal.

        Every network wait is bounded by the time left, and the deadline is checked after each chunk, so a server
        that drips its response cannot stretch one attempt past the deadline by more than one read.
        """
        assert self._client is not None
        deadline = time.monotonic() + self.timeout_ms / 1000

        def left() -> float:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise httpx.ReadTimeout(f"no complete response within {self.timeout_ms:g}ms")
            return remaining

        with self._client.stream("POST", url, content=data, headers=headers, timeout=httpx.Timeout(left())) as r:
            chunks: list[bytes] = []
            for chunk in r.iter_bytes():
                chunks.append(chunk)
                left()
            return r.status_code, b"".join(chunks)

    def close(self) -> None:
        if self._client is not None:
            self._client.close()


# ---------------------------------------------------------------- the reporter shell


@dataclass(slots=True)
class ExportOptions:
    env: Mapping[str, str]
    out: Writer | None = None
    strict: bool = False
    run_id: str | None = None
    now: Callable[[], int] | None = None
    transport: httpx.BaseTransport | None = None
    sleep: Callable[[float], None] = time.sleep
    timeout_ms: float = EXPORT_TIMEOUT_MS
    """Total deadline per request attempt in milliseconds, body included; retried like any transient failure."""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _default_run_id(now_ms: int) -> str:
    return f"{iso_timestamp(now_ms)}-{os.urandom(3).hex()}"


class Exporter:
    """A reporter that exports at the end of the run. Subclasses implement ``send``."""

    name = "exporter"

    def __init__(self, opts: ExportOptions) -> None:
        self.opts = opts

    def on_run_start(self, info: object) -> None:
        return None

    def on_case_done(self, verdict: object) -> None:
        return None

    def configured(self) -> str | None:
        """Why the exporter cannot run (a missing key), or None."""
        return None

    def _http(self, base: str, headers: Mapping[str, str]) -> Http:
        return Http(base, headers, self.opts.transport, self.opts.sleep, self.opts.timeout_ms)

    def send(self, cases: list[Case], run_id: str, report: Mapping[str, Any]) -> str:
        raise NotImplementedError

    def on_run_end(self, report: Mapping[str, Any]) -> None:
        out = self.opts.out or sys.stderr
        missing = self.configured()
        if missing is not None:
            self._fail(out, missing)
            return
        now = (self.opts.now or _now_ms)()
        run_id = self.opts.run_id or _default_run_id(now)
        cases = exported_cases(report, run_id, now)
        if not cases:
            return
        try:
            where = self.send(cases, run_id, report)
        except ViewportEvalsError as err:
            self._fail(out, err.message)
            return
        out.write(
            f"viewport-evals: exported {len(cases)} case{'' if len(cases) == 1 else 's'} to {self.name}: {where}\n"
        )

    def _fail(self, out: Writer, message: str) -> None:
        if self.opts.strict:
            raise ViewportEvalsError("evals.export_failed", f"{self.name} export failed: {message}")
        out.write(f"viewport-evals: {self.name} export failed (results are unaffected): {message}\n")


def _iso_us(ms: int) -> str:
    """``2026-01-01T00:00:00.000000Z`` (LangSmith wants microseconds)."""
    return datetime.fromtimestamp(ms / 1000, UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# ---------------------------------------------------------------- Langfuse


def _otlp_value(v: object) -> Json:
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        return {"intValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, str):
        return {"stringValue": v}
    if isinstance(v, list):
        return {"arrayValue": {"values": [_otlp_value(x) for x in v]}}  # pyright: ignore[reportUnknownVariableType, reportUnknownArgumentType]
    return {"stringValue": stable_json(v)}


def _case_attributes(c: Case, run_id: str) -> Json:
    v = c.verdict
    attrs: Json = {
        "viewport.evals.case.id": c.id,
        "viewport.evals.status": v["status"],
        "viewport.evals.passed": v["status"] in ("pass", "xfail"),
        "viewport.evals.passes": v["passes"],
        "viewport.evals.required": v["required"],
        "viewport.evals.total": v["total"],
        "viewport.evals.run_id": run_id,
        "viewport.evals.mode": v.get("mode"),
        "viewport.evals.file": v.get("file"),
    }
    return {k: x for k, x in attrs.items() if x is not None}


class Langfuse(Exporter):
    name = "langfuse"

    def configured(self) -> str | None:
        env = self.opts.env
        if not env.get("LANGFUSE_PUBLIC_KEY") or not env.get("LANGFUSE_SECRET_KEY"):
            return "set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY"
        return None

    def send(self, cases: list[Case], run_id: str, report: Mapping[str, Any]) -> str:
        env = self.opts.env
        base = env.get("LANGFUSE_BASE_URL") or env.get("LANGFUSE_HOST") or "https://cloud.langfuse.com"
        token = base64.b64encode(f"{env['LANGFUSE_PUBLIC_KEY']}:{env['LANGFUSE_SECRET_KEY']}".encode()).decode()
        headers = {"authorization": f"Basic {token}", "x-langfuse-ingestion-version": "4"}
        http = self._http(base, headers)
        try:
            for chunk in _chunks(cases):
                spans: list[Json] = []
                for c in chunk:
                    attrs = _case_attributes(c, run_id)
                    attrs["langfuse.trace.name"] = c.id
                    attrs["langfuse.trace.input"] = stable_json(c.input)
                    attrs["langfuse.trace.output"] = stable_json(c.output)
                    spans.append({
                        "traceId": c.trace_id,
                        "spanId": c.span_id,
                        "name": c.id,
                        "kind": 1,
                        "startTimeUnixNano": str(c.start_ms * 1_000_000),
                        "endTimeUnixNano": str(c.end_ms * 1_000_000),
                        "attributes": [{"key": k, "value": _otlp_value(x)} for k, x in attrs.items()],
                        "status": {"code": 2, "message": c.error} if c.error else {"code": 1},
                    })  # fmt: skip
                body = {
                    "resourceSpans": [
                        {
                            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": SOURCE}}]},
                            "scopeSpans": [{"scope": {"name": SOURCE}, "spans": spans}],
                        }
                    ]
                }
                http.post("/api/public/otel/v1/traces", body)
            scores: list[Json] = []
            for c in cases:
                for s in c.scores:
                    item: Json = {
                        "id": uuid_of(f"{run_id}/{c.id}/{s.name}"),
                        "traceId": c.trace_id,
                        "name": s.name,
                        "value": s.value,
                        "dataType": "BOOLEAN" if s.kind == "boolean" else "NUMERIC",
                        "metadata": {"source": SOURCE, "run_id": run_id},
                    }
                    if s.comment is not None:
                        item["comment"] = s.comment
                    scores.append(item)
            for chunk in _chunks(scores):
                http.post("/api/public/scores", list(chunk))
        finally:
            http.close()
        return base


def langfuse_reporter(**kw: Any) -> Exporter:
    return Langfuse(_options(kw))


# ---------------------------------------------------------------- Braintrust


class Braintrust(Exporter):
    name = "braintrust"

    def configured(self) -> str | None:
        return None if self.opts.env.get("BRAINTRUST_API_KEY") else "set BRAINTRUST_API_KEY"

    def send(self, cases: list[Case], run_id: str, report: Mapping[str, Any]) -> str:
        env = self.opts.env
        base = env.get("BRAINTRUST_API_URL") or "https://api.braintrust.dev"
        http = self._http(base, {"authorization": f"Bearer {env['BRAINTRUST_API_KEY']}"})
        project = env.get("BRAINTRUST_PROJECT") or SOURCE
        try:
            pid = http.post("/v1/project", {"name": project})["id"]
            exp = http.post(
                "/v1/experiment",
                {
                    "project_id": pid,
                    "name": f"{SOURCE} {run_id}",
                    "ensure_new": True,
                    "metadata": {"source": SOURCE, "run_id": run_id, "mode": report.get("mode")},
                },
            )["id"]
            events: list[Json] = []
            for c in cases:
                meta = _metadata(c, run_id)
                meta["comments"] = {s.name: s.comment for s in c.scores if s.comment is not None}
                e: Json = {
                    "id": c.uuid,
                    "input": c.input,
                    "output": c.output,
                    "scores": {s.name: s.value for s in c.scores},
                    "metadata": meta,
                    "tags": list(c.verdict.get("tags") or []),
                    "metrics": {"start": c.start_ms / 1000, "end": c.end_ms / 1000},
                }
                if c.error is not None:
                    e["error"] = c.error
                events.append(e)
            for chunk in _chunks(events):
                http.post(f"/v1/experiment/{exp}/insert", {"events": list(chunk)})
        finally:
            http.close()
        return f"{base} experiment {exp}"


def braintrust_reporter(**kw: Any) -> Exporter:
    return Braintrust(_options(kw))


# ---------------------------------------------------------------- LangSmith


class LangSmith(Exporter):
    name = "langsmith"

    def _key(self) -> str | None:
        return self.opts.env.get("LANGSMITH_API_KEY") or self.opts.env.get("LANGCHAIN_API_KEY")

    def configured(self) -> str | None:
        return None if self._key() else "set LANGSMITH_API_KEY"

    def send(self, cases: list[Case], run_id: str, report: Mapping[str, Any]) -> str:
        env = self.opts.env
        base = env.get("LANGSMITH_ENDPOINT") or "https://api.smith.langchain.com"
        http = self._http(base, {"x-api-key": str(self._key())})
        project = env.get("LANGSMITH_PROJECT") or SOURCE
        try:
            session = http.post("/api/v2/sessions?upsert=true", {"name": project, "type": "PROJECT"})["id"]
            runs: list[Json] = []
            for c in cases:
                start = datetime.fromtimestamp(c.start_ms / 1000, UTC).strftime("%Y%m%dT%H%M%S%fZ")
                run: Json = {
                    "id": c.uuid,
                    "trace_id": c.uuid,
                    "dotted_order": f"{start}{c.uuid}",
                    "name": c.id,
                    "run_type": "chain",
                    "inputs": {"input": c.input},
                    "outputs": {"output": c.output},
                    "start_time": _iso_us(c.start_ms),
                    "end_time": _iso_us(c.end_ms),
                    "session_id": session,
                    "tags": list(c.verdict.get("tags") or []),
                    "extra": {"metadata": _metadata(c, run_id)},
                }
                if c.error is not None:
                    run["error"] = c.error
                runs.append(run)
            for chunk in _chunks(runs):
                http.post("/api/v1/runs/batch", {"post": list(chunk)})
            for c in cases:
                for s in c.scores:
                    fb: Json = {
                        "id": uuid_of(f"{run_id}/{c.id}/{s.name}"),
                        "run_id": c.uuid,
                        "trace_id": c.uuid,
                        "session_id": session,
                        "key": s.name,
                        "score": s.value,
                        "feedback_source": {"type": "api", "metadata": {"source": SOURCE, "run_id": run_id}},
                    }
                    if s.comment is not None:
                        fb["comment"] = s.comment
                    http.post("/api/v1/feedback", fb)
        finally:
            http.close()
        return f"{base} project {project}"


def langsmith_reporter(**kw: Any) -> Exporter:
    return LangSmith(_options(kw))


# ---------------------------------------------------------------- Phoenix


class Phoenix(Exporter):
    name = "phoenix"

    def send(self, cases: list[Case], run_id: str, report: Mapping[str, Any]) -> str:
        env = self.opts.env
        base = env.get("PHOENIX_BASE_URL") or env.get("PHOENIX_COLLECTOR_ENDPOINT") or "http://localhost:6006"
        key = env.get("PHOENIX_API_KEY")
        http = self._http(base, {"authorization": f"Bearer {key}"} if key else {})
        project = env.get("PHOENIX_PROJECT_NAME") or SOURCE
        try:
            spans: list[Json] = []
            for c in cases:
                attrs = _case_attributes(c, run_id)
                attrs["openinference.span.kind"] = "CHAIN"
                attrs["input.value"] = stable_json(c.input)
                attrs["output.value"] = stable_json(c.output)
                span: Json = {
                    "name": c.id,
                    "context": {"trace_id": c.trace_id, "span_id": c.span_id},
                    "span_kind": "CHAIN",
                    "parent_id": None,
                    "start_time": iso_timestamp(c.start_ms),
                    "end_time": iso_timestamp(c.end_ms),
                    "status_code": "ERROR" if c.error else "OK",
                    "attributes": attrs,
                }
                if c.error:
                    span["status_message"] = c.error
                spans.append(span)
            for chunk in _chunks(spans):
                http.post(f"/v1/projects/{project}/spans", {"data": list(chunk)})
            annotations: list[Json] = []
            for c in cases:
                for s in c.scores:
                    result: Json = {"score": s.value}
                    if s.kind == "boolean":
                        result["label"] = "pass" if s.value == 1 else "fail"
                    if s.comment is not None:
                        result["explanation"] = s.comment
                    annotations.append({
                        "span_id": c.span_id,
                        "name": s.name,
                        "annotator_kind": "CODE",
                        "result": result,
                        "metadata": {"source": SOURCE, "run_id": run_id},
                        "identifier": SOURCE,
                    })  # fmt: skip
            for chunk in _chunks(annotations):
                http.post("/v1/span_annotations?sync=false", {"data": list(chunk)})
        finally:
            http.close()
        return f"{base} project {project}"


def phoenix_reporter(**kw: Any) -> Exporter:
    return Phoenix(_options(kw))


# ---------------------------------------------------------------- OpenTelemetry


class OtelExporter(Exporter):
    """One span per case through the OpenTelemetry API (``viewport.evals.case``). A no-op without an SDK."""

    name = "otel"

    def on_run_end(self, report: Mapping[str, Any]) -> None:
        try:
            from opentelemetry import trace as ot  # noqa: PLC0415 - optional dependency
            from opentelemetry.trace import Status, StatusCode  # noqa: PLC0415
        except ImportError:
            return
        now = (self.opts.now or _now_ms)()
        run_id = self.opts.run_id or _default_run_id(now)
        tracer = ot.get_tracer(SOURCE)
        for c in exported_cases(report, run_id, now):
            attrs = _case_attributes(c, run_id)
            for s in c.scores:
                attrs[f"viewport.evals.score.{s.name}"] = s.value
            span = tracer.start_span("viewport.evals.case", start_time=c.start_ms * 1_000_000, attributes=attrs)
            if c.error:
                span.set_status(Status(StatusCode.ERROR, c.error))
            span.end(end_time=c.end_ms * 1_000_000)


def otel_reporter(**kw: Any) -> Exporter:
    return OtelExporter(_options(kw))


def _options(kw: Mapping[str, Any]) -> ExportOptions:
    env = kw.get("env")
    return ExportOptions(
        env=dict(os.environ) if env is None else env,
        out=kw.get("out"),
        strict=bool(kw.get("strict", False)),
        run_id=kw.get("run_id"),
        now=kw.get("now"),
        transport=kw.get("transport"),
        sleep=kw.get("sleep") or time.sleep,
        timeout_ms=kw.get("timeout_ms") or EXPORT_TIMEOUT_MS,
    )


EXPORTERS: Mapping[str, Callable[..., Exporter]] = {
    "langfuse": langfuse_reporter,
    "braintrust": braintrust_reporter,
    "langsmith": langsmith_reporter,
    "phoenix": phoenix_reporter,
    "otel": otel_reporter,
}
