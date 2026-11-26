/**
 * Score exporters: the requests must match spec/exporters/*.golden.json byte for byte (Python asserts the same
 * goldens), plus retries, failure modes and the OTel span reporter.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stableJson } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { ViewportEvalsError } from "../../src/errors.js";
import { caseScores, reporterFor, uuidOf } from "../../src/report/index.js";
import type { Report } from "../../src/run/runner.js";

const SPEC = join(import.meta.dirname, "..", "..", "..", "spec", "exporters");
const report = JSON.parse(readFileSync(join(SPEC, "report.json"), "utf8")) as Report;
const RESPONSES: Record<string, unknown> = {
  "/v1/project": { id: "proj-1" },
  "/v1/experiment": { id: "exp-1" },
  "/api/v2/sessions": { id: "00000000-0000-8000-8000-000000000001" },
};
const HEADERS = ["authorization", "content-type", "x-api-key", "x-langfuse-ingestion-version"];

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

function fake(fail: number[] = []) {
  const requests: Recorded[] = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    const u = new URL(url);
    const headers: Record<string, string> = {};
    for (const h of HEADERS) if (init.headers[h] !== undefined) headers[h] = init.headers[h] as string;
    requests.push({ method: init.method, path: u.pathname + u.search, headers, body: init.body });
    const status = fail.shift();
    if (status !== undefined) return new Response(JSON.stringify({ error: "nope" }), { status });
    return new Response(JSON.stringify(RESPONSES[u.pathname] ?? {}), { status: 200 });
  };
  return { requests, fetch };
}

const goldenEnv = (name: string) =>
  (JSON.parse(readFileSync(join(SPEC, `${name}.golden.json`), "utf8")) as { env: Record<string, string> }).env;

async function exportWith(
  name: string,
  f: ReturnType<typeof fake>,
  extra: { env?: Record<string, string>; strict?: boolean } = {},
) {
  const chunks: string[] = [];
  const r = reporterFor(name, {
    out: { write: (s: string) => chunks.push(s) },
    env: extra.env ?? goldenEnv("langfuse"),
    runId: "run-1",
    now: () => 1767225600000,
    fetch: f.fetch,
    sleep: async () => {},
    ...(extra.strict ? { strict: true } : {}),
  });
  await r.onRunEnd?.(report);
  return chunks.join("");
}

describe("score exporters", () => {
  for (const name of ["langfuse", "braintrust", "langsmith", "phoenix"]) {
    it(`${name} sends exactly the shared golden requests`, async () => {
      const golden = JSON.parse(readFileSync(join(SPEC, `${name}.golden.json`), "utf8")) as {
        requests: Array<{ method: string; path: string; headers: Record<string, string>; body: unknown }>;
      };
      const f = fake();
      expect(await exportWith(name, f)).toContain("exported 3 cases");
      expect(f.requests.map((r) => [r.method, r.path, r.headers])).toEqual(
        golden.requests.map((g) => [g.method, g.path, g.headers]),
      );
      f.requests.forEach((r, i) => expect(r.body).toBe(stableJson(golden.requests[i]?.body)));
    });
  }

  it("scores follow the contract and ids are shared with Python", () => {
    const flaky = caseScores(report.verdicts[1] as Report["verdicts"][number]);
    expect(flaky.map((s) => [s.name, s.value])).toEqual([
      ["viewport.passed", 0],
      ["viewport.pass_rate", 1 / 3],
      ["output", 1 / 3],
    ]);
    expect(uuidOf("run-1/flaky")).toBe("a615a606-5538-8085-a6ed-5a2744d62a24");
  });

  it("retries transient failures, and failures never fail the run unless strict", async () => {
    const f = fake([503, 429]);
    expect(await exportWith("phoenix", f)).toContain("exported");
    expect(f.requests).toHaveLength(4);
    const bad = fake([400]);
    expect(await exportWith("phoenix", bad)).toContain("phoenix export failed (results are unaffected)");
    expect(bad.requests).toHaveLength(1);
    await expect(exportWith("phoenix", fake([500, 500, 500]), { strict: true })).rejects.toBeInstanceOf(
      ViewportEvalsError,
    );
    expect(await exportWith("langfuse", fake(), { env: {} })).toContain("set LANGFUSE_PUBLIC_KEY");
    expect(await exportWith("langsmith", fake(), { env: {} })).toContain("set LANGSMITH_API_KEY");
    await expect(exportWith("braintrust", fake(), { env: {}, strict: true })).rejects.toThrow(/BRAINTRUST_API_KEY/);
  });

  it("gives up on a request that hangs past timeoutMs (default 30s), retrying first", async () => {
    let calls = 0;
    let signal: AbortSignal | undefined;
    const r = reporterFor("phoenix", {
      out: { write: () => {} },
      env: goldenEnv("phoenix"),
      strict: true,
      timeoutMs: 20,
      sleep: async () => {},
      fetch: (_url, init) => {
        calls++;
        signal = init.signal;
        return new Promise<Response>(() => {});
      },
    });
    await expect(r.onRunEnd?.(report)).rejects.toThrow(/TimeoutError/);
    expect(calls).toBe(3);
    expect(signal?.aborted).toBe(true);
  });

  it("otel emits one span per case through the OpenTelemetry API", async () => {
    const api = await import("@opentelemetry/api");
    const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = await import(
      "@opentelemetry/sdk-trace-base"
    );
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    api.trace.setGlobalTracerProvider(provider);
    await reporterFor("otel", { runId: "run-1", now: () => 1767225600000 }).onRunEnd?.(report);
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(["viewport.evals.case", "viewport.evals.case", "viewport.evals.case"]);
    expect(spans[1]?.attributes["viewport.evals.case.id"]).toBe("flaky");
    expect(spans[1]?.attributes["viewport.evals.score.viewport.pass_rate"]).toBe(1 / 3);
    expect(spans[2]?.status.code).toBe(api.SpanStatusCode.ERROR);
    api.trace.disable();
  });
});
