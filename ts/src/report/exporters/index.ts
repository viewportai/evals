/**
 * Score exporters: `langfuse`, `braintrust`, `langsmith`, `phoenix` and `otel`. Each verdict and its assertion scores
 * go to the platform's scores or feedback API. Batched, retried with backoff, never fatal to the run unless `strict`
 * (`--strict-export`). Payloads are byte-identical to Python, pinned by spec/exporters. No runtime dependency: fetch.
 */
import { isoTimestamp, stableJson } from "@viewportai/core";
import { ViewportEvalsError } from "../../errors.js";
import { redactPayload } from "../../replay/redact.js";
import type { Report, Verdict } from "../../run/runner.js";
import { sha256Hex } from "../../util.js";
import { headline } from "../format.js";
import type { Reporter, ReporterOptions, Writer } from "../types.js";

type Json = Record<string, unknown>;
const SOURCE = "viewport-evals";
const BATCH = 100;
const RETRY_WAITS_MS = [500, 1000];

// ---------------------------------------------------------------- shared model (spec/exporters/README.md)

export const traceId = (runId: string, caseId: string): string => sha256Hex(`${runId}/${caseId}`).slice(0, 32);
export const spanId = (runId: string, caseId: string): string => sha256Hex(`${runId}/${caseId}/span`).slice(0, 16);

/** A version 8 UUID derived from `key`: stable, so a re-export overwrites instead of duplicating. */
export function uuidOf(key: string): string {
  const h = sha256Hex(key).slice(0, 32);
  const v = "89ab"[Number.parseInt(h[16] as string, 16) & 3];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface Score {
  name: string;
  value: number;
  kind: "boolean" | "numeric";
  comment?: string;
}

/** The scores exported for one verdict, in the contract's order. */
export function caseScores(v: Verdict): Score[] {
  const out: Score[] = [
    {
      name: "viewport.passed",
      value: v.status === "pass" || v.status === "xfail" ? 1 : 0,
      kind: "boolean",
      comment: headline(v) || v.status,
    },
  ];
  const runs = v.runs ?? [];
  if (runs.length) out.push({ name: "viewport.pass_rate", value: v.passes / v.total, kind: "numeric" });
  const names: string[] = [];
  for (const r of runs) for (const a of r.assertions) if (!names.includes(a.name)) names.push(a.name);
  for (const name of names) {
    const found = runs.flatMap((r) => r.assertions.filter((a) => a.name === name));
    const passed = found.filter((a) => a.passed).length;
    const failing = found.find((a) => !a.passed);
    out.push({
      name,
      value: passed / found.length,
      kind: "numeric",
      comment: (failing ?? (found[0] as (typeof found)[number])).message,
    });
    const scores = found.flatMap((a) => (typeof a.score === "number" ? [a.score] : []));
    if (scores.length)
      out.push({ name: `${name}:score`, value: scores.reduce((x, y) => x + y, 0) / scores.length, kind: "numeric" });
  }
  return out;
}

interface Case {
  verdict: Verdict;
  id: string;
  traceId: string;
  spanId: string;
  uuid: string;
  startMs: number;
  endMs: number;
  input: unknown;
  output: unknown;
  error: string | undefined;
  scores: Score[];
}

const nullish = (v: unknown): unknown => (v === undefined ? null : v);

function exportedCases(report: Report, runId: string, nowMs: number): Case[] {
  const out: Case[] = [];
  for (const v of report.verdicts) {
    if (v.status === "skip") continue;
    const t = (v.runs[0]?.trajectory ?? {}) as Json;
    const terr = (t.error ?? undefined) as { message?: string } | undefined;
    out.push({
      verdict: v,
      id: v.id,
      traceId: traceId(runId, v.id),
      spanId: spanId(runId, v.id),
      uuid: uuidOf(`${runId}/${v.id}`),
      startMs: nowMs,
      endMs: nowMs + Math.round(v.duration_ms ?? 0),
      input: nullish(t.input),
      output: nullish(t.output),
      error: v.error?.message || terr?.message || undefined,
      scores: caseScores(v),
    });
  }
  return out;
}

function metadata(c: Case, runId: string): Json {
  const v = c.verdict;
  const m: Json = {
    source: SOURCE,
    run_id: runId,
    case_id: c.id,
    status: v.status,
    passes: v.passes,
    required: v.required,
    total: v.total,
  };
  if (v.mode !== undefined) m.mode = v.mode;
  if (v.file !== undefined) m.file = v.file;
  m.tags = [...(v.tags ?? [])];
  return m;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
}

// ---------------------------------------------------------------- HTTP with retries

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<Response>;

/** Default per-request timeout: a stalled backend must not hang the run. */
export const EXPORT_TIMEOUT_MS = 30_000;

/** Settle with `work`, or reject with the signal's reason once it aborts (a fetch that ignores its signal too). */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

class Http {
  constructor(
    readonly base: string,
    readonly headers: Record<string, string>,
    readonly fetch: FetchLike,
    readonly sleep: (ms: number) => Promise<void>,
    readonly timeoutMs: number = EXPORT_TIMEOUT_MS,
  ) {}

  async post(path: string, body: unknown): Promise<Json> {
    const url = this.base.replace(/\/+$/, "") + path;
    const init = {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      // Every string is masked (keys, tokens, URL credentials) before it leaves the process, as fixtures are.
      body: stableJson(redactPayload(body)),
    };
    let last = "";
    for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt++) {
      try {
        // The timeout covers the whole exchange, body included. AbortSignal.timeout runs on real time, so a
        // simulated clock with patched timers cannot stretch or shrink it.
        const signal = AbortSignal.timeout(this.timeoutMs);
        const r = await abortable(this.fetch(url, { ...init, signal }), signal);
        const text = await abortable(r.text(), signal);
        if (r.status < 300) return text ? (JSON.parse(text) as Json) : {};
        last = `HTTP ${r.status}: ${text.slice(0, 200)}`;
        if (r.status !== 408 && r.status !== 429 && r.status < 500) break;
      } catch (err) {
        last = `${err instanceof Error ? err.name : "Error"}: ${err instanceof Error ? err.message : String(err)}`;
      }
      const wait = RETRY_WAITS_MS[attempt];
      if (wait !== undefined) await this.sleep(wait);
    }
    throw new ViewportEvalsError("evals.export_failed", `POST ${path}: ${last}`);
  }
}

// ---------------------------------------------------------------- the reporter shell

export interface ExporterOptions extends ReporterOptions {
  /** Fail the run when the export fails (`--strict-export`). Default: print a warning and keep the verdicts. */
  strict?: boolean;
  /** Names this export, and seeds every id. Default: the time plus a random suffix. */
  runId?: string;
  /** Epoch milliseconds the cases are stamped with. Default: now. */
  now?: () => number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Per-request timeout in milliseconds, retried like any transient failure. Default 30000. */
  timeoutMs?: number;
}

type Env = Readonly<Record<string, string | undefined>>;

abstract class Exporter implements Reporter {
  abstract readonly name: string;
  constructor(readonly options: ExporterOptions) {}

  protected get env(): Env {
    return this.options.env ?? process.env;
  }
  protected http(base: string, headers: Record<string, string>): Http {
    return new Http(
      base,
      headers,
      this.options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
      this.options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      this.options.timeoutMs ?? EXPORT_TIMEOUT_MS,
    );
  }
  /** Why the exporter cannot run (a missing key), or undefined. */
  protected configured(): string | undefined {
    return undefined;
  }
  protected abstract send(cases: Case[], runId: string, report: Report): Promise<string>;

  async onRunEnd(report: Report): Promise<void> {
    const out: Writer = this.options.out ?? process.stderr;
    const missing = this.configured();
    if (missing !== undefined) return this.fail(out, missing);
    const now = (this.options.now ?? Date.now)();
    const runId = this.options.runId ?? `${isoTimestamp(now)}-${Math.random().toString(16).slice(2, 8)}`;
    const cases = exportedCases(report, runId, now);
    if (!cases.length) return;
    let where: string;
    try {
      where = await this.send(cases, runId, report);
    } catch (err) {
      if (err instanceof ViewportEvalsError) return this.fail(out, err.message);
      throw err;
    }
    out.write(
      `viewport-evals: exported ${cases.length} case${cases.length === 1 ? "" : "s"} to ${this.name}: ${where}\n`,
    );
  }

  private fail(out: Writer, message: string): void {
    if (this.options.strict)
      throw new ViewportEvalsError("evals.export_failed", `${this.name} export failed: ${message}`);
    out.write(`viewport-evals: ${this.name} export failed (results are unaffected): ${message}\n`);
  }
}

const isoUs = (ms: number): string => isoTimestamp(ms).replace(/Z$/, "000Z");

function caseAttributes(c: Case, runId: string): Array<[string, unknown]> {
  const v = c.verdict;
  const attrs: Array<[string, unknown]> = [
    ["viewport.evals.case.id", c.id],
    ["viewport.evals.status", v.status],
    ["viewport.evals.passed", v.status === "pass" || v.status === "xfail"],
    ["viewport.evals.passes", v.passes],
    ["viewport.evals.required", v.required],
    ["viewport.evals.total", v.total],
    ["viewport.evals.run_id", runId],
    ["viewport.evals.mode", v.mode],
    ["viewport.evals.file", v.file],
  ];
  return attrs.filter(([, x]) => x !== undefined && x !== null);
}

// ---------------------------------------------------------------- Langfuse

function otlpValue(v: unknown): Json {
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(otlpValue) } };
  return { stringValue: stableJson(v) };
}

class Langfuse extends Exporter {
  readonly name = "langfuse";
  protected override configured(): string | undefined {
    return this.env.LANGFUSE_PUBLIC_KEY && this.env.LANGFUSE_SECRET_KEY
      ? undefined
      : "set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY";
  }
  protected async send(cases: Case[], runId: string): Promise<string> {
    const env = this.env;
    const base = env.LANGFUSE_BASE_URL || env.LANGFUSE_HOST || "https://cloud.langfuse.com";
    const token = Buffer.from(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`).toString("base64");
    const http = this.http(base, { authorization: `Basic ${token}`, "x-langfuse-ingestion-version": "4" });
    for (const chunk of chunks(cases)) {
      const spans = chunk.map((c) => {
        const attrs = caseAttributes(c, runId);
        attrs.push(
          ["langfuse.trace.name", c.id],
          ["langfuse.trace.input", stableJson(c.input)],
          ["langfuse.trace.output", stableJson(c.output)],
        );
        return {
          traceId: c.traceId,
          spanId: c.spanId,
          name: c.id,
          kind: 1,
          startTimeUnixNano: `${c.startMs}000000`,
          endTimeUnixNano: `${c.endMs}000000`,
          attributes: attrs.map(([key, value]) => ({ key, value: otlpValue(value) })),
          status: c.error ? { code: 2, message: c.error } : { code: 1 },
        };
      });
      await http.post("/api/public/otel/v1/traces", {
        resourceSpans: [
          {
            resource: { attributes: [{ key: "service.name", value: { stringValue: SOURCE } }] },
            scopeSpans: [{ scope: { name: SOURCE }, spans }],
          },
        ],
      });
    }
    const scores = cases.flatMap((c) =>
      c.scores.map((s) => {
        const item: Json = {
          id: uuidOf(`${runId}/${c.id}/${s.name}`),
          traceId: c.traceId,
          name: s.name,
          value: s.value,
          dataType: s.kind === "boolean" ? "BOOLEAN" : "NUMERIC",
          metadata: { source: SOURCE, run_id: runId },
        };
        if (s.comment !== undefined) item.comment = s.comment;
        return item;
      }),
    );
    for (const chunk of chunks(scores)) await http.post("/api/public/scores", chunk);
    return base;
  }
}

// ---------------------------------------------------------------- Braintrust

class Braintrust extends Exporter {
  readonly name = "braintrust";
  protected override configured(): string | undefined {
    return this.env.BRAINTRUST_API_KEY ? undefined : "set BRAINTRUST_API_KEY";
  }
  protected async send(cases: Case[], runId: string, report: Report): Promise<string> {
    const env = this.env;
    const base = env.BRAINTRUST_API_URL || "https://api.braintrust.dev";
    const http = this.http(base, { authorization: `Bearer ${env.BRAINTRUST_API_KEY}` });
    const project = env.BRAINTRUST_PROJECT || SOURCE;
    const pid = (await http.post("/v1/project", { name: project })).id;
    const exp = (
      await http.post("/v1/experiment", {
        project_id: pid,
        name: `${SOURCE} ${runId}`,
        ensure_new: true,
        metadata: { source: SOURCE, run_id: runId, mode: report.mode },
      })
    ).id;
    const events = cases.map((c) => {
      const meta = metadata(c, runId);
      meta.comments = Object.fromEntries(
        c.scores.flatMap((s) => (s.comment !== undefined ? [[s.name, s.comment]] : [])),
      );
      const e: Json = {
        id: c.uuid,
        input: c.input,
        output: c.output,
        scores: Object.fromEntries(c.scores.map((s) => [s.name, s.value])),
        metadata: meta,
        tags: [...(c.verdict.tags ?? [])],
        metrics: { start: c.startMs / 1000, end: c.endMs / 1000 },
      };
      if (c.error !== undefined) e.error = c.error;
      return e;
    });
    for (const chunk of chunks(events)) await http.post(`/v1/experiment/${String(exp)}/insert`, { events: chunk });
    return `${base} experiment ${String(exp)}`;
  }
}

// ---------------------------------------------------------------- LangSmith

class LangSmith extends Exporter {
  readonly name = "langsmith";
  private key(): string | undefined {
    return this.env.LANGSMITH_API_KEY || this.env.LANGCHAIN_API_KEY || undefined;
  }
  protected override configured(): string | undefined {
    return this.key() ? undefined : "set LANGSMITH_API_KEY";
  }
  protected async send(cases: Case[], runId: string): Promise<string> {
    const env = this.env;
    const base = env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com";
    const http = this.http(base, { "x-api-key": String(this.key()) });
    const project = env.LANGSMITH_PROJECT || SOURCE;
    const session = (await http.post("/api/v2/sessions?upsert=true", { name: project, type: "PROJECT" })).id;
    const runs = cases.map((c) => {
      const start = isoUs(c.startMs).replace(/[-:.]/g, "");
      const run: Json = {
        id: c.uuid,
        trace_id: c.uuid,
        dotted_order: `${start}${c.uuid}`,
        name: c.id,
        run_type: "chain",
        inputs: { input: c.input },
        outputs: { output: c.output },
        start_time: isoUs(c.startMs),
        end_time: isoUs(c.endMs),
        session_id: session,
        tags: [...(c.verdict.tags ?? [])],
        extra: { metadata: metadata(c, runId) },
      };
      if (c.error !== undefined) run.error = c.error;
      return run;
    });
    for (const chunk of chunks(runs)) await http.post("/api/v1/runs/batch", { post: chunk });
    for (const c of cases) {
      for (const s of c.scores) {
        const fb: Json = {
          id: uuidOf(`${runId}/${c.id}/${s.name}`),
          run_id: c.uuid,
          trace_id: c.uuid,
          session_id: session,
          key: s.name,
          score: s.value,
          feedback_source: { type: "api", metadata: { source: SOURCE, run_id: runId } },
        };
        if (s.comment !== undefined) fb.comment = s.comment;
        await http.post("/api/v1/feedback", fb);
      }
    }
    return `${base} project ${project}`;
  }
}

// ---------------------------------------------------------------- Phoenix

class Phoenix extends Exporter {
  readonly name = "phoenix";
  protected async send(cases: Case[], runId: string): Promise<string> {
    const env = this.env;
    const base = env.PHOENIX_BASE_URL || env.PHOENIX_COLLECTOR_ENDPOINT || "http://localhost:6006";
    const key = env.PHOENIX_API_KEY;
    const http = this.http(base, key ? { authorization: `Bearer ${key}` } : {});
    const project = env.PHOENIX_PROJECT_NAME || SOURCE;
    const spans = cases.map((c) => {
      const attrs = Object.fromEntries(caseAttributes(c, runId));
      attrs["openinference.span.kind"] = "CHAIN";
      attrs["input.value"] = stableJson(c.input);
      attrs["output.value"] = stableJson(c.output);
      const span: Json = {
        name: c.id,
        context: { trace_id: c.traceId, span_id: c.spanId },
        span_kind: "CHAIN",
        parent_id: null,
        start_time: isoTimestamp(c.startMs),
        end_time: isoTimestamp(c.endMs),
        status_code: c.error ? "ERROR" : "OK",
        attributes: attrs,
      };
      if (c.error) span.status_message = c.error;
      return span;
    });
    for (const chunk of chunks(spans)) await http.post(`/v1/projects/${project}/spans`, { data: chunk });
    const annotations = cases.flatMap((c) =>
      c.scores.map((s) => {
        const result: Json = { score: s.value };
        if (s.kind === "boolean") result.label = s.value === 1 ? "pass" : "fail";
        if (s.comment !== undefined) result.explanation = s.comment;
        return {
          span_id: c.spanId,
          name: s.name,
          annotator_kind: "CODE",
          result,
          metadata: { source: SOURCE, run_id: runId },
          identifier: SOURCE,
        };
      }),
    );
    for (const chunk of chunks(annotations)) await http.post("/v1/span_annotations?sync=false", { data: chunk });
    return `${base} project ${project}`;
  }
}

// ---------------------------------------------------------------- OpenTelemetry

/** One span per case through the OpenTelemetry API (`viewport.evals.case`). A no-op without the API package. */
class OtelExporter extends Exporter {
  readonly name = "otel";
  protected async send(): Promise<string> {
    return "";
  }
  override async onRunEnd(report: Report): Promise<void> {
    let api: typeof import("@opentelemetry/api");
    try {
      api = await import("@opentelemetry/api");
    } catch {
      return;
    }
    const now = (this.options.now ?? Date.now)();
    const runId = this.options.runId ?? `${isoTimestamp(now)}-${Math.random().toString(16).slice(2, 8)}`;
    const tracer = api.trace.getTracer(SOURCE);
    for (const c of exportedCases(report, runId, now)) {
      const attributes: Record<string, string | number | boolean> = {};
      for (const [k, v] of caseAttributes(c, runId)) attributes[k] = v as string | number | boolean;
      for (const s of c.scores) attributes[`viewport.evals.score.${s.name}`] = s.value;
      const span = tracer.startSpan("viewport.evals.case", { startTime: c.startMs, attributes });
      if (c.error) span.setStatus({ code: api.SpanStatusCode.ERROR, message: c.error });
      span.end(c.endMs);
    }
  }
}

export const langfuseReporter = (options: ExporterOptions = {}): Reporter => new Langfuse(options);
export const braintrustReporter = (options: ExporterOptions = {}): Reporter => new Braintrust(options);
export const langsmithReporter = (options: ExporterOptions = {}): Reporter => new LangSmith(options);
export const phoenixReporter = (options: ExporterOptions = {}): Reporter => new Phoenix(options);
export const otelReporter = (options: ExporterOptions = {}): Reporter => new OtelExporter(options);

export const EXPORTERS: Readonly<Record<string, (options: ExporterOptions) => Reporter>> = {
  langfuse: langfuseReporter,
  braintrust: braintrustReporter,
  langsmith: langsmithReporter,
  phoenix: phoenixReporter,
  otel: otelReporter,
};
