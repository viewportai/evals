import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  trace as coreTrace,
  defineTool,
  SPAN_ATTRIBUTES,
  type Trajectory,
  withToolServer,
  wrapTool,
} from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { describe, expect, it } from "vitest";
import { casesDirOf } from "../src/cli/import.js";
import { formatDiff, trajectoryDiff, unchanged } from "../src/diff/index.js";
import { importedOf } from "../src/fixture.js";
import { outputOf, parseTimestamp, promptOf } from "../src/import/common.js";
import type { FetchLike } from "../src/import/fetch.js";
import { importTraces, parseTraces, redactTrajectory, sampleTraces } from "../src/import/index.js";
import { Trace } from "../src/index.js";
import { RecordedTools } from "../src/replay/tools.js";
import { cli, project } from "./cli/helpers.js";

const SAMPLES = join(import.meta.dirname, "../../spec/conformance/import/samples");
const sample = (name: string) => readFileSync(join(SAMPLES, name), "utf8");

describe("import helpers", () => {
  it("parses RFC 3339 with any fraction and zone, and nothing else", () => {
    expect(parseTimestamp("2026-11-23T09:15:00.123456")).toBe(Date.UTC(2026, 10, 23, 9, 15, 0) + 123.456);
    expect(parseTimestamp("2026-11-23T10:15:00+01:00")).toBe(Date.UTC(2026, 10, 23, 9, 15, 0));
    expect(parseTimestamp("2026-11-23T08:45:00-0030")).toBe(Date.UTC(2026, 10, 23, 9, 15, 0));
    expect(parseTimestamp("yesterday")).toBeUndefined();
    expect(parseTimestamp(5)).toBeUndefined();
  });

  it("finds the prompt in vendor inputs", () => {
    expect(promptOf("hi")).toBe("hi");
    expect(promptOf('{"question":"q"}')).toBe("q");
    expect(promptOf({ messages: [{ role: "user", content: [{ type: "text", text: "a" }, "b"] }] })).toBe("a\nb");
    expect(promptOf([[{ lc: 1, id: ["x", "HumanMessage"], kwargs: { content: "lc" } }]])).toBe("lc");
    expect(promptOf({ messages: [{ role: "assistant", content: "no" }] })).toBeUndefined();
    expect(promptOf(42)).toBeUndefined();
  });

  it("reads the answer from vendor outputs", () => {
    expect(outputOf({ output: '"quoted"' })).toBe("quoted");
    expect(outputOf({ role: "assistant", content: "x" })).toBe("x");
    expect(outputOf({ lc: 1, id: ["AIMessage"], kwargs: { content: "y" } })).toBe("y");
    expect(outputOf({ a: 1 })).toEqual({ a: 1 });
    expect(outputOf("{not json")).toBe("{not json");
  });

  it("finds the cases directory from a glob", () => {
    expect(casesDirOf(["evals/**/*.yaml"])).toBe("evals");
    expect(casesDirOf(["tests/cases/*.yml"])).toBe("tests/cases");
    expect(casesDirOf(["*.yaml"])).toBe(".");
    expect(casesDirOf([])).toBe("evals");
  });
});

describe("importTraces", () => {
  it("reads every vendor format from JSONL too", () => {
    const rows = JSON.parse(sample("braintrust-btql.json")).data as unknown[];
    const traces = parseTraces(rows.map((r) => JSON.stringify(r)).join("\n"), "bt.jsonl");
    expect(traces.map((t) => [t.format, t.id])).toEqual([["braintrust", "bt-root"]]);
    const runs = JSON.parse(sample("langsmith-v2-trace-runs.json")).items as unknown[];
    expect(parseTraces(JSON.stringify(runs), "ls.json")[0]?.format).toBe("langsmith");
    const obs = JSON.parse(sample("langfuse-v2-observations.json")).data as unknown[];
    expect(parseTraces(JSON.stringify(obs), "lf.json")[0]?.trajectory.events).toHaveLength(7);
    expect(parseTraces(JSON.stringify([JSON.parse(sample("langfuse-trace-export.json"))]), "x")[0]?.id).toBe(
      "lf-trace-2",
    );
  });

  it("refuses what it cannot read", async () => {
    expect(() => parseTraces("", "a")).toThrow(/a: empty file/);
    expect(() => parseTraces('{"x":1}', "a")).toThrow(/not a trajectory, OTLP JSON/);
    expect(() => parseTraces('{"resourceSpans":[]}', "a")).toThrow(/no GenAI spans/);
    expect(() => parseTraces('{"data":[]}', "a")).toThrow(/not a trajectory/);
    expect(() => parseTraces('{"a":1}\n{"b":2}', "a")).toThrow(/header line without "events"/);
    expect(() => parseTraces('{"id":"t"}\n{"type":"x"}\nnot json\n{"type":"y"}', "a")).toThrow(/a:3: invalid JSON/);
    expect(() => parseTraces('{"id":"t"}\n{"type":"x"}\n{"type":', "a")).toThrow(/a:3: invalid JSON/);
    await expect(importTraces("nope.json", { cwd: SAMPLES })).rejects.toThrow(/no such file or directory/);
    const empty = project({ "a.txt": "x" });
    await expect(importTraces(".", { cwd: empty })).rejects.toThrow(/no .json or .jsonl files/);
  });

  it("redacts keys case-insensitively and masks credentials", () => {
    const t = redactTrajectory(
      {
        events: [
          { type: "tool_call", tool_name: "x", args: { Email: "a@b.co", note: "key sk-abcdefghijklmnopqrstu" } },
        ],
      } as Trajectory,
      ["email"],
    );
    expect(t.events[0]).toMatchObject({ args: { Email: "[REDACTED]", note: "key [REDACTED]" } });
  });

  it("redacts credential key segments, not words that merely contain one (Python asserts the same)", () => {
    const args = {
      author: "dana",
      session_id: "s-1",
      episode_id: "ep_1",
      session_token: "st",
      auth_header: "ah",
      clientSecret: "cs",
      APIKey: "ak",
    };
    const t = redactTrajectory({ events: [{ type: "tool_call", tool_name: "x", args }] } as Trajectory);
    expect((t.events[0] as { args: unknown }).args).toEqual({
      author: "dana",
      session_id: "s-1",
      episode_id: "ep_1",
      session_token: "[REDACTED]",
      auth_header: "[REDACTED]",
      clientSecret: "[REDACTED]",
      APIKey: "[REDACTED]",
    });
  });

  it("samples by hash of the id, stably", () => {
    const traces = parseTraces(sample("multi-trace.json"), "m");
    const two = sampleTraces(traces, 2);
    expect(sampleTraces(traces, 3)).toEqual(expect.arrayContaining(two));
    expect(sampleTraces(traces, 10)).toHaveLength(4);
    expect(() => sampleTraces(traces, 0)).toThrow(/positive integer/);
  });
});

describe("online fetch", () => {
  const recorder = (bodies: Array<{ status?: number; body: unknown }>) => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, ...init });
      const next = bodies.shift() ?? { body: {} };
      return { status: next.status ?? 200, text: async () => JSON.stringify(next.body) };
    };
    return { calls, fetch };
  };

  it("pages Langfuse observations with Basic auth", async () => {
    const page = JSON.parse(sample("langfuse-v2-observations.json")) as { data: unknown[] };
    const { calls, fetch } = recorder([
      { body: { data: page.data.slice(0, 3), meta: { cursor: "c2" } } },
      { body: { data: page.data.slice(3), meta: {} } },
    ]);
    const env = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_HOST: "https://lf.example/" };
    const [t] = await importTraces("langfuse:lf-trace-1", { env, fetch });
    expect(t?.trajectory.events).toHaveLength(7);
    expect(calls[0]?.url).toBe(
      "https://lf.example/api/public/v2/observations?traceId=lf-trace-1&fields=core%2Cbasic%2Ctime%2Cio%2Cmetadata%2Cmodel%2Cusage&limit=1000",
    );
    expect(calls[0]?.headers.authorization).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
    expect(calls[1]?.url).toMatch(/&cursor=c2$/);
  });

  it("uses LangSmith v2 with a project id, else the v1 query", async () => {
    const runs = JSON.parse(sample("langsmith-v2-trace-runs.json"));
    const id = "018e4c7e-0000-7000-8000-000000000001";
    const v2 = recorder([{ body: runs }]);
    await importTraces(`langsmith:${id}`, {
      env: { LANGSMITH_API_KEY: "k", LANGSMITH_PROJECT_ID: "p1" },
      fetch: v2.fetch,
    });
    expect(v2.calls[0]?.url).toMatch(
      new RegExp(`^https://api\\.smith\\.langchain\\.com/api/v2/traces/${id}/runs\\?project_id=p1&selects=ID&`),
    );
    expect(v2.calls[0]?.headers["x-api-key"]).toBe("k");
    const v1 = recorder([{ body: { runs: runs.items, cursors: {} } }]);
    await importTraces(`langsmith:${id}`, { env: { LANGCHAIN_API_KEY: "k2" }, fetch: v1.fetch });
    expect(v1.calls[0]).toMatchObject({ method: "POST", body: `{"trace":"${id}"}` });
  });

  it("queries Braintrust with BTQL", async () => {
    const { calls, fetch } = recorder([{ body: JSON.parse(sample("braintrust-btql.json")) }]);
    const env = { BRAINTRUST_API_KEY: "bk", BRAINTRUST_PROJECT_ID: "proj-1" };
    const [t] = await importTraces("braintrust:bt-root", { env, fetch });
    expect(t?.trajectory.output).toBe("A ceramic coating for a 2022 Model Y is $1,150.");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      query: "SELECT * FROM project_logs('proj-1') WHERE root_span_id = 'bt-root'",
      fmt: "json",
    });
  });

  it("explains missing keys, bad ids and failed requests", async () => {
    const ok = recorder([]).fetch;
    await expect(importTraces("langfuse:x", { env: {}, fetch: ok })).rejects.toThrow(/LANGFUSE_PUBLIC_KEY/);
    await expect(importTraces("langsmith:x", { env: {}, fetch: ok })).rejects.toThrow(/LANGSMITH_API_KEY/);
    await expect(importTraces("braintrust:x", { env: {}, fetch: ok })).rejects.toThrow(/BRAINTRUST_API_KEY/);
    await expect(importTraces("braintrust:x", { env: { BRAINTRUST_API_KEY: "k" }, fetch: ok })).rejects.toThrow(
      /BRAINTRUST_PROJECT_ID/,
    );
    const env = { LANGSMITH_API_KEY: "k" };
    await expect(importTraces("langsmith:a'b", { env, fetch: ok })).rejects.toThrow(/is not a trace id/);
    await expect(
      importTraces("langsmith:x", { env, fetch: recorder([{ status: 401, body: "no" }]).fetch }),
    ).rejects.toThrow(/HTTP 401/);
    const broken: FetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    await expect(importTraces("langsmith:x", { env, fetch: broken })).rejects.toThrow(/ECONNRESET/);
    const html: FetchLike = async () => ({ status: 200, text: async () => "<html>" });
    await expect(importTraces("langsmith:x", { env, fetch: html })).rejects.toThrow(/not JSON/);
    await expect(importTraces("langsmith:x", { env, fetch: recorder([{ body: { runs: [] } }]).fetch })).rejects.toThrow(
      /not found/,
    );
  });
});

describe("viewport-evals import", () => {
  const config = 'export default { evals: { agent: () => "ok" } };\n';

  it("writes a new case with placeholders and an imported fixture", async () => {
    const dir = project({
      "viewport.config.mjs": config,
      "evals/.keep": "",
      "trace.json": sample("langfuse-v2-observations.json"),
    });
    const io = { now: () => new Date("2026-11-25T00:00:00Z") };
    const r = await cli(["import", "trace.json", "--case", "refund", "--tag", "golden", "--redact", "to"], dir, io);
    expect(r.out).toBe(
      "wrote case refund to evals/refund.yaml\nwrote 1 run to evals/__fixtures__/refund.fixture.json\nnext: viewport-evals run --accept, then review and commit the diff\n",
    );
    expect(
      readFileSync(join(dir, "evals/refund.yaml"), "utf8"),
    ).toBe(`# Imported from trace.json (trace lf-trace-1) by viewport-evals import.
# Review it, run \`viewport-evals run --accept\` to fill the ~ placeholders, then commit the case and fixture.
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
`);
    const f = JSON.parse(readFileSync(join(dir, "evals/__fixtures__/refund.fixture.json"), "utf8"));
    expect(f.runs[0].source).toBe("imported");
    expect(f.case_hash).toMatch(/^sha256:/);
    expect(JSON.stringify(f)).not.toContain("dana@example.com");
    expect((await cli(["validate"], dir)).code).toBe(0);
    expect((await cli(["run", "--mode", "rescore"], dir)).out).toMatch(/refund/);
    expect((await cli(["import", "trace.json", "--case", "refund", "--append"], dir, io)).out).toBe(
      "appended 1 run to evals/__fixtures__/refund.fixture.json\n",
    );
  });

  it("escapes a trace id with line breaks so it cannot add keys to the case", async () => {
    const evil = "lf-1\nskip: true\nagent: evil\r\x1b\u2028\u0085#";
    const dir = project({
      "viewport.config.mjs": config,
      "evals/.keep": "",
      "t.json": JSON.stringify({ id: evil, input: "hi\nskip: true", events: [] }),
    });
    expect((await cli(["import", "t.json", "--case", "inj"], dir)).code).toBe(0);
    const text = readFileSync(join(dir, "evals/inj.yaml"), "utf8");
    expect(text.split("\n").slice(0, 5).join("\n")).toBe(
      [
        "# Imported from t.json (trace lf-1\\x0Askip: true\\x0Aagent: evil\\x0D\\x1B\\u2028\\x85#) by viewport-evals import.",
        "# Review it, run `viewport-evals run --accept` to fill the ~ placeholders, then commit the case and fixture.",
        'id: "inj"',
        'description: "Imported trajectory trace lf-1\\nskip: true\\nagent: evil\\r\\x1B\\u2028\\x85#."',
        'tags: ["imported"]',
      ].join("\n"),
    );
    const doc = loadYaml(text).value as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(["id", "description", "tags", "input", "replay", "expect"]);
    expect(doc.description).toBe(`Imported trajectory trace ${evil}.`);
    expect(doc.input).toBe("hi\nskip: true");
    expect((await cli(["validate"], dir)).code).toBe(0);
  });

  it("refuses to write a fixture or case through a directory symlinked out of the project", async () => {
    const dir = project({ "viewport.config.mjs": config, "evals/.keep": "", "trace.json": sample("multi-trace.json") });
    const elsewhere = mkdtempSync(join(tmpdir(), "vpe-elsewhere-"));
    try {
      symlinkSync(elsewhere, join(dir, "evals/__fixtures__"), "dir");
      const r = await cli(["import", "trace.json", "--case", "esc"], dir);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/not writing outside the project/);
      expect(existsSync(join(dir, "evals/esc.yaml"))).toBe(false);
      symlinkSync(elsewhere, join(dir, "cases"), "dir");
      const c = await cli(["import", "trace.json", "--case", "esc2", "--dir", "cases"], dir);
      expect(c.err).toMatch(/not writing outside the project/);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("samples traces into one case each, in --dir", async () => {
    const dir = project({ "viewport.config.mjs": config, "multi.json": sample("multi-trace.json") });
    const r = await cli(["import", "multi.json", "--case", "golden", "--sample", "2", "--dir", "cases"], dir);
    expect(r.out.match(/wrote case golden-\d to cases\/golden-\d\.yaml/g)).toHaveLength(2);
    expect(existsSync(join(dir, "cases/__fixtures__/golden-1.fixture.json"))).toBe(true);
    expect(readFileSync(join(dir, "cases/golden-1.yaml"), "utf8")).toMatch(/tags: \["imported"\]/);
    expect((await cli(["import", "multi.json", "--case", "x", "--sample", "2", "--out", "f.json"], dir)).err).toMatch(
      /cannot be used with --sample/,
    );
  });

  it("writes the input's JSON when it holds no prompt, and refuses to clobber a file", async () => {
    const dir = project({
      "viewport.config.mjs": config,
      "t.json": JSON.stringify({ input: { order: 7 }, events: [] }),
      "evals/taken.yaml": "id: other\ninput: x\n",
    });
    await cli(["import", "t.json", "--case", "obj"], dir);
    expect(readFileSync(join(dir, "evals/obj.yaml"), "utf8")).toMatch(
      /# The trace input holds no plain prompt[^\n]*\ninput: "\{\\"order\\":7\}"/,
    );
    expect((await cli(["import", "t.json", "--case", "taken"], dir)).err).toMatch(/exists but holds no case "taken"/);
    expect((await cli(["import", "a", "b", "--case", "x"], dir)).err).toMatch(/exactly one source/);
    expect((await cli(["import", "--help"], dir)).out).toMatch(/langfuse:<trace id>/);
  });
});

describe("TrajectoryDiff", () => {
  const base: Trajectory = {
    id: "t-1",
    output: "Refunded.",
    events: [
      { type: "model_call", model: "toy", usage: { input_tokens: 10, output_tokens: 1, cost_usd: 0.01 } },
      { type: "tool_call", tool_name: "lookup", args: { id: 1 } },
      { type: "tool_call", tool_name: "escalate", args: {} },
    ],
  } as Trajectory;
  const cand: Trajectory = {
    output: "Emailed.",
    events: [
      { type: "model_call", model: "toy", usage: { input_tokens: 12, output_tokens: 1, cost_usd: 0.02 } },
      { type: "tool_call", tool_name: "lookup", args: { id: 2, extra: true } },
      { type: "tool_call", tool_name: "send_email", args: {} },
    ],
  } as Trajectory;

  it("formats every part", () => {
    const d = trajectoryDiff(base, cand, { source: "imported" });
    expect(formatDiff(d)).toBe(`tools: 0 same, 1 changed, 1 added, 1 removed
  ~ lookup
      $.extra: + true
      $.id: 1 -> 2
  - escalate
  + send_email
output: changed
  - "Refunded."
  + "Emailed."
model_calls: 1 -> 1 (0)
tokens: 11 -> 13 (+2)
cost_usd: 0.01 -> 0.02 (+0.01)
latency_ms: ? -> ? (unknown)
`);
    expect(unchanged(d)).toBe(false);
    expect(d.baseline).toEqual({ source: "imported", trajectory: "t-1" });
    const removed = trajectoryDiff(
      { events: [{ type: "tool_call", tool_name: "x", args: { a: 1 } }] } as Trajectory,
      {
        events: [{ type: "tool_call", tool_name: "x", args: {} }],
      } as Trajectory,
    );
    expect(formatDiff(removed)).toMatch(/\$\.a: - 1/);
    const withViolations = trajectoryDiff(base, cand, {
      invariants: [{ name: "no email", never: { tool: "send_email" } }],
    });
    expect(formatDiff(withViolations)).toMatch(/violations: 1 new\n {2}no email: events\[2\]/);
    expect(unchanged(trajectoryDiff(base, base))).toBe(true);
  });

  it("is on the Trace view", () => {
    const t = new Trace(cand);
    expect(t.diff(new Trace(base)).steps.map((s) => s.op)).toEqual(["changed", "removed", "added"]);
    expect(t.diff(base, { source: "x" }).baseline?.source).toBe("x");
  });

  it("reads a fixture run's imported trajectory", () => {
    expect(importedOf(undefined)).toBeUndefined();
    expect(importedOf({ trajectory: base })).toBeUndefined();
    expect(importedOf({ source: "imported", trajectory: base })).toBe(base);
    expect(importedOf({ source: "imported", baseline: cand, trajectory: base })).toBe(cand);
  });
});

describe("viewport-evals diff", () => {
  const fixture = (runs: unknown[]) => JSON.stringify({ id: "c", runs });
  const tr = (tools: string[], output = "ok") => ({
    output,
    events: [
      { type: "model_call", model: "toy", usage: { cost_usd: 0.01 } },
      ...tools.map((t) => ({ type: "tool_call", tool_name: t, args: {} })),
    ],
  });

  it("compares fixtures, reports and trajectories", async () => {
    const dir = project({
      "a.fixture.json": fixture([{ trajectory: tr(["lookup"]) }]),
      "b.fixture.json": fixture([{ trajectory: tr(["lookup", "refund"]) }]),
      "report.json": JSON.stringify({ verdicts: [{ id: "c", runs: [{ trajectory: tr(["lookup"]) }] }] }),
      "t.json": JSON.stringify(tr(["lookup"])),
    });
    const text = await cli(["diff", "a.fixture.json", "b.fixture.json"], dir);
    expect(text.out).toMatch(/^tools: 1 same, 0 changed, 1 added, 0 removed\n {2}= lookup\n {2}\+ refund\n/);
    expect((await cli(["diff", "a.fixture.json", "b.fixture.json", "--fail-on-change"], dir)).code).toBe(1);
    expect((await cli(["diff", "report.json", "t.json", "--case", "c", "--fail-on-change"], dir)).code).toBe(0);
    const json = await cli(["diff", "t.json", "b.fixture.json", "--json", "--out", "d.json"], dir);
    expect(JSON.parse(json.out).$schema).toBe("https://getviewport.com/schemas/evals/trajectory_diff/v1.json");
    expect(JSON.parse(readFileSync(join(dir, "d.json"), "utf8")).baseline).toEqual({ source: "t.json" });
    expect((await cli(["diff", "a.fixture.json", "b.fixture.json", "--run", "2"], dir)).err).toMatch(/no run 2/);
    expect((await cli(["diff", "report.json", "t.json", "--case", "zz"], dir)).err).toMatch(/no case "zz"/);
    expect((await cli(["diff", "a.fixture.json"], dir)).err).toMatch(/a baseline and a candidate/);
    expect((await cli(["diff", "--help"], dir)).out).toMatch(/--against imported/);
  });

  it("diffs against the imported trace", async () => {
    const dir = project({
      "viewport.config.mjs": 'export default { evals: { agent: () => "ok" } };\n',
      "evals/c.yaml": "input: x\n",
      "evals/__fixtures__/c.fixture.json": fixture([
        { source: "imported", baseline: tr(["lookup"], "prod"), exchanges: [], trajectory: tr(["lookup", "x"]) },
      ]),
      "plain.fixture.json": fixture([{ trajectory: tr([]) }]),
      "report.json": JSON.stringify({ verdicts: [{ id: "c", runs: [{ trajectory: tr(["lookup"], "prod") }] }] }),
    });
    const own = await cli(["diff", "--against", "imported", "evals/__fixtures__/c.fixture.json", "--json"], dir);
    expect(JSON.parse(own.out).steps.map((s: { op: string }) => s.op)).toEqual(["same", "added"]);
    const byCase = await cli(["diff", "--against", "imported", "report.json", "--case", "c", "--fail-on-change"], dir);
    expect(byCase.code).toBe(0);
    expect((await cli(["diff", "--against", "imported", "plain.fixture.json"], dir)).err).toMatch(/pass --case/);
    expect((await cli(["diff", "--against", "imported", "plain.fixture.json", "--case", "q"], dir)).err).toMatch(
      /no case "q"/,
    );
    expect((await cli(["diff", "--against", "prod", "x"], dir)).err).toMatch(/takes "imported"/);
  });
});

describe("recorded tool results", () => {
  const recording = {
    events: [
      { type: "tool_call", tool_name: "lookup", args: { id: 1 }, result: { served: 1 } },
      { type: "tool_call", tool_name: "lookup", args: { id: 1 }, result: { served: 2 } },
      { type: "tool_call", tool_name: "lookup", args: { id: 9 }, error: { type: "NotFound", message: "no 9" } },
    ],
  } as Trajectory;
  const real = defineTool({
    name: "lookup",
    input_schema: { type: "object", properties: { id: { type: "number" } } },
    execute: async ({ id }) => ({ real: id }),
  });

  it("serves any core-recorded tool in order, by name and canonical args, marked viewport.tool.served", async () => {
    const recorded = new RecordedTools(recording);
    const { trajectory } = await coreTrace(() =>
      withToolServer(recorded.serve, async () => [
        await real.execute({ id: 1 }),
        await real.execute({ id: 1 }),
        await real.execute({ id: 9 }).catch((e: Error & { code?: string }) => `${e.code}: ${e.message}`),
        await real.execute({ id: 2 }).catch((e: Error & { code?: string }) => e.code),
      ]),
    );
    expect(trajectory.output).toEqual([{ served: 1 }, { served: 2 }, "NotFound: no 9", "evals.replay_tool_miss"]);
    expect(
      trajectory.events.map(
        (e) => (e as { result?: unknown }).result ?? (e as { error?: { type: string } }).error?.type,
      ),
    ).toEqual([{ served: 1 }, { served: 2 }, "NotFound", "evals.replay_tool_miss"]);
    expect(trajectory.events.every((e) => e.attributes?.[SPAN_ATTRIBUTES.tool_served] === true)).toBe(true);
    expect(recorded.misses).toEqual([{ tool_name: "lookup", args: { id: 2 }, handled: "error" }]);
    expect(recorded.unused).toBe(0);
    expect(await real.execute({ id: 3 })).toEqual({ real: 3 }); // no server: runs for real
  });

  it("runs the tool on a live miss, or a world miss when a world has the tool", async () => {
    const foreign = wrapTool({
      name: "lookup",
      input_schema: { type: "object" },
      execute: async () => ({ foreign: true }),
    });
    const run = (r: RecordedTools) => withToolServer(r.serve, () => foreign.execute({ id: 5 }));
    expect(await run(new RecordedTools({ events: [] }, { onMiss: "live" }))).toEqual({ foreign: true });
    expect(await run(new RecordedTools({ events: [] }, { onMiss: "world", worldHas: () => true }))).toEqual({
      foreign: true,
    });
    await expect(run(new RecordedTools({ events: [] }, { onMiss: "world" }))).rejects.toThrow(/no world has a tool/);
  });
});

describe("import nesting limit", () => {
  const traj = (args: string) => `{"output":"x","events":[{"type":"tool_call","tool_name":"t","args":{"a":${args}}}]}`;
  const deep = (n: number) => "[".repeat(n) + "]".repeat(n);

  it("refuses JSON nested deeper than 128 levels instead of overflowing the stack", () => {
    for (const text of [traj(deep(5000)), `${traj(deep(5000))}\n${traj("1")}`]) {
      let err: unknown;
      try {
        parseTraces(text, "deep.json");
      } catch (e) {
        err = e;
      }
      expect(err).toMatchObject({
        code: "evals.import_invalid",
        message: "deep.json: JSON nested deeper than 128 levels",
      });
    }
  });

  it("counts only structure: 128 levels and brackets inside strings are fine", () => {
    // The document wraps the value in 4 levels: {events:[{args:{a: ...}}]}.
    expect(parseTraces(traj(deep(124)), "ok.json")).toHaveLength(1);
    expect(() => parseTraces(traj(deep(125)), "x.json")).toThrow(/nested deeper than 128 levels/);
    expect(parseTraces(traj(JSON.stringify(`${"[{".repeat(500)}\\"`)), "s.json")).toHaveLength(1);
  });
});
