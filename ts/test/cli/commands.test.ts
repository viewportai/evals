import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SpecError } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { describe, expect, it } from "vitest";
import { roundUp2 } from "../../src/cli/accept.js";
import { parseTrace, trajectoriesFromOtlp } from "../../src/cli/import.js";
import { migrateCaseText, migrateFixture } from "../../src/cli/migrate.js";
import { projectSchema } from "../../src/cli/schema.js";
import { eventLine } from "../../src/cli/show.js";
import { resolveConfig } from "../../src/config.js";
import { DEFAULT_PRICES } from "../../src/pricing.js";
import { AGENT_CONFIG, cli, project } from "./helpers.js";

const FIXTURE = {
  id: "refund",
  recorded_at: "2026-11-25T10:00:00.000Z",
  recorder: { package: "viewport-evals", version: "0.1.0", language: "python" },
  runs: [
    {
      exchanges: [],
      trajectory: {
        output: "Refund R-1 issued.",
        events: [
          { type: "agent", id: "a1", name: "support" },
          {
            type: "model_call",
            id: "m1",
            parent_id: "a1",
            model: "toy",
            usage: { input_tokens: 10, output_tokens: 2, cost_usd: 0.0001 },
            latency_ms: 900,
          },
          {
            type: "tool_call",
            id: "t1",
            parent_id: "a1",
            tool_name: "issue_refund",
            args: { order_id: "A-1" },
            result: { refund_id: "R-1" },
            latency_ms: 12,
          },
          {
            type: "approval",
            parent_id: "t1",
            tool_name: "issue_refund",
            decision: "ask",
            status: "approved",
            decided_by: "slack:U1",
          },
        ],
      },
    },
  ],
  judgments: { "sha256:x": { judge: "default", passed: true } },
};

describe("main", () => {
  it("prints help, version and rejects unknown commands", async () => {
    expect((await cli([], "/")).code).toBe(2);
    expect((await cli(["--help"], "/")).out).toMatch(/^viewport-evals \d+\.\d+\.\d+: trajectory tests/);
    expect((await cli(["--version"], "/")).out).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect(await cli(["frobnicate"], "/")).toMatchObject({
      code: 2,
      err: expect.stringMatching(/^unknown command "frobnicate"/),
    });
  });

  it("maps config errors to exit 2", async () => {
    const dir = project({ "viewport.config.mjs": "export default { evals: { concurency: 2 } };\n" });
    const r = await cli(["validate"], dir);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^evals\.config_invalid: .*evals\.concurency: unknown option/);
  });
});

describe("validate", () => {
  it("reports valid files, hints and issues", async () => {
    const ok = project({
      "evals/a.yaml": "input: x\nexpect: { model_calls: 4 }\n",
      "evals/b.yaml": "cases:\n  - { id: b1, input: y }\n  - { id: b2, input: z }\n",
    });
    const r = await cli(["validate"], ok);
    expect(r.code).toBe(0);
    expect(r.out).toContain("a: hint: expect.model_calls: 4 means exactly 4 model calls; did you mean { max: 4 }?");
    expect(r.out).toContain("3 cases in 2 files: valid\n");
    const bad = project({ "x.yaml": "input: x\nexpectt: {}\n" });
    const b = await cli(["validate", "x.yaml"], bad);
    expect(b.code).toBe(2);
    expect(b.out).toMatch(/x\.yaml:2:1 expectt: .*Did you mean "expect"\?\n1 issue\n$/);
    expect((await cli(["validate", "-h"], bad)).out).toMatch(/^Usage/);
  });

  it("prints invariant warnings once without failing", async () => {
    const dir = project({
      "evals/policy.yaml": "rules: {}\ninvariants:\n  - { name: grant first, each: { tool: a }, after: { tool: b } }\n",
      "evals/cases.yaml":
        "cases:\n  - { id: c1, input: x, expect: { invariants: { file: policy.yaml } } }\n" +
        "  - { id: c2, input: y, expect: { invariants: { file: policy.yaml } } }\n",
    });
    const r = await cli(["validate", "evals/cases.yaml"], dir);
    expect(r.code).toBe(0);
    const warnings = r.out.split("\n").filter((l) => l.startsWith("warning: "));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /policy\.yaml:3:5 invariants\[0\]: after has no same: one earlier event covers every later guarded event \(invariant\.uncorrelated\)$/,
    );
  });
});

describe("show", () => {
  it("prints a tree", async () => {
    const dir = project({ "f.json": JSON.stringify(FIXTURE) });
    const r = await cli(["show", "f.json"], dir);
    expect(r.out).toBe(
      [
        "refund  recorded 2026-11-25T10:00:00.000Z  by python viewport-evals 0.1.0",
        "",
        "run 1 of 1  0 recorded exchanges",
        "  agent support",
        "    model toy  10 in / 2 out  900ms  $0.0001",
        '    tool issue_refund {"order_id":"A-1"} -> {"refund_id":"R-1"}  12ms',
        "      approval issue_refund ask -> approved by slack:U1",
        '  output: "Refund R-1 issued."',
        "  tools: issue_refund | 1 model call | 12 tokens | $0.0001",
        "",
        "1 cached judgment",
        "",
      ].join("\n"),
    );
    expect((await cli(["show", "f.json", "--run", "2"], dir)).err).toMatch(/the fixture has 1 run/);
    expect((await cli(["show"], dir)).code).toBe(2);
    expect((await cli(["show", "f.json", "--run", "x"], dir)).code).toBe(2);
  });

  it("renders every event type", () => {
    const p = DEFAULT_PRICES;
    expect(eventLine({ type: "skill_load", skill: "refunds", tokens: 40 }, p)).toBe("skill refunds loaded (40 tokens)");
    expect(eventLine({ type: "skill_unload", skill: "refunds", reason: "done" }, p)).toBe(
      "skill refunds unloaded (done)",
    );
    expect(eventLine({ type: "handoff", from_agent: "a", to_agent: "b" }, p)).toBe("handoff a -> b");
    expect(eventLine({ type: "message", role: "user", content: "hi" } as never, p)).toBe('message user: "hi"');
    expect(eventLine({ type: "guardrail", triggered: true } as never, p)).toBe('guardrail {"triggered":true}');
    expect(eventLine({ type: "tool_call", tool_name: "x", error: { type: "E", message: "m" } }, p)).toBe(
      "tool x {} -> error E: m",
    );
    expect(eventLine({ type: "agent", name: "a", error: { type: "E", message: "m" } }, p)).toBe("agent a  error E: m");
  });
});

describe("schema", () => {
  it("prints schemas and writes a project schema", async () => {
    const dir = project({
      "viewport.config.mjs":
        "export default { evals: { agents: { support: () => 1 }, assertions: { 'no-pii': () => true } } };\n",
    });
    expect(JSON.parse((await cli(["schema"], dir)).out).$id).toBe("https://getviewport.com/schemas/evals/case/v1.json");
    expect(JSON.parse((await cli(["schema", "report"], dir)).out).$id).toContain("report");
    expect((await cli(["schema", "nope"], dir)).code).toBe(2);
    expect((await cli(["schema", "report", "--project"], dir)).code).toBe(2);
    const r = await cli(["schema", "--project"], dir);
    expect(r.out).toMatch(/^wrote \.viewport\/case\.schema\.json/);
    const s = readFileSync(join(dir, ".viewport/case.schema.json"), "utf8");
    expect(s).toContain('"support"');
    expect(s).toContain('"no-pii"');
  });

  it("exports plugin option schemas when available", () => {
    const plugin = Object.assign(() => true, {
      optionsSchema: {
        "~standard": {
          jsonSchema: { input: () => ({ $schema: "x", type: "object", properties: { max: { type: "number" } } }) },
        },
      },
    });
    const s = JSON.stringify(projectSchema(resolveConfig({ assertions: { "max-words": plugin } })));
    expect(s).toContain('"max-words":{"type":"object","properties":{"max":{"type":"number"}}}');
  });
});

describe("init", () => {
  it("creates files once and never overwrites", async () => {
    const dir = project({});
    const r = await cli(["init"], dir);
    expect(r.out).toContain("created  viewport.config.ts");
    expect(r.out).toContain("created  .github/workflows/evals.yml");
    expect(readFileSync(join(dir, "evals/example.yaml"), "utf8")).toMatch(/^# yaml-language-server: \$schema=/);
    expect((await cli(["init"], dir)).out).toContain("exists   viewport.config.ts (left alone)");
    const nc = project({});
    await cli(["init", "--no-ci"], nc);
    expect(existsSync(join(nc, ".github"))).toBe(false);
    expect((await cli(["validate"], dir)).code).toBe(0);
  });
});

describe("import", () => {
  const otlp = {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId: "t",
                spanId: "a",
                name: "invoke_agent support",
                startTimeUnixNano: "0",
                endTimeUnixNano: "3000000000",
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } },
                  { key: "gen_ai.agent.name", value: { stringValue: "support" } },
                ],
              },
              {
                traceId: "t",
                spanId: "m",
                parentSpanId: "a",
                startTimeUnixNano: "0",
                endTimeUnixNano: "1000000000",
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                  { key: "gen_ai.request.model", value: { stringValue: "toy" } },
                  { key: "gen_ai.provider.name", value: { stringValue: "anthropic" } },
                  { key: "gen_ai.response.id", value: { stringValue: "r1" } },
                  {
                    key: "gen_ai.response.finish_reasons",
                    value: { arrayValue: { values: [{ stringValue: "tool_use" }] } },
                  },
                  { key: "gen_ai.usage.input_tokens", value: { intValue: "10" } },
                  { key: "gen_ai.usage.output_tokens", value: { intValue: 3 } },
                  { key: "gen_ai.usage.cache_creation.input_tokens", value: { intValue: "4" } },
                ],
              },
              {
                traceId: "t",
                spanId: "x",
                parentSpanId: "gone",
                startTimeUnixNano: "1000000000",
                endTimeUnixNano: "2000000000",
                status: { code: 2, message: "nope" },
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                  { key: "gen_ai.tool.name", value: { stringValue: "lookup" } },
                  { key: "gen_ai.tool.call.id", value: { stringValue: "c1" } },
                  { key: "gen_ai.tool.call.arguments", value: { stringValue: '{"id":1}' } },
                  { key: "error.type", value: { stringValue: "NotFound" } },
                  { key: "flag", value: { boolValue: true } },
                  { key: "ratio", value: { doubleValue: 0.5 } },
                ],
              },
              { traceId: "t", spanId: "z", attributes: [{ key: "other", value: {} }] },
            ],
          },
        ],
      },
    ],
  };

  it("maps OTLP GenAI spans", () => {
    const [t] = trajectoriesFromOtlp(otlp);
    expect(t?.latency_ms).toBe(3000);
    expect(t?.events).toEqual([
      {
        id: "m",
        parent_id: "a",
        started_at: "1970-01-01T00:00:00.000Z",
        latency_ms: 1000,
        type: "model_call",
        model: "toy",
        provider: "anthropic",
        response_id: "r1",
        finish_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 3, cache_write_tokens: 4 },
      },
      {
        id: "x",
        started_at: "1970-01-01T00:00:01.000Z",
        latency_ms: 1000,
        type: "tool_call",
        tool_name: "lookup",
        call_id: "c1",
        args: { id: 1 },
        error: { type: "NotFound", message: "nope" },
      },
      { id: "a", started_at: "1970-01-01T00:00:00.000Z", latency_ms: 3000, type: "agent", name: "support" },
    ]);
  });

  it("detects formats and rejects junk", () => {
    expect(parseTrace('{"events":[]}', "a")).toHaveLength(1);
    expect(parseTrace('[{"events":[]},{"events":[]}]', "a")).toHaveLength(2);
    expect(parseTrace('{"id":"trj"}\n{"type":"model_call","model":"m"}\n', "a")[0]?.events).toHaveLength(1);
    expect(() => parseTrace("", "a")).toThrow(/empty file/);
    expect(() => parseTrace('{"x":1}', "a")).toThrow(/not a trajectory/);
    expect(() => parseTrace('{"resourceSpans":[]}', "a")).toThrow(/no GenAI spans/);
    expect(() => parseTrace('{"events":[]}\n{"type":"x"}', "a")).toThrow(/header line without "events"/);
    expect(() => parseTrace("{}\nnot json", "a")).toThrow(/a:2: invalid JSON/);
  });

  it("writes and appends fixtures for a case", async () => {
    const dir = project({
      "viewport.config.mjs": AGENT_CONFIG,
      "evals/refund.yaml": "input: x\nexpect: { tools: [lookup] }\n",
      "trace.json": JSON.stringify(otlp),
    });
    const io = { now: () => new Date("2026-11-25T00:00:00Z") };
    expect((await cli(["import", "trace.json", "--case", "refund"], dir, io)).out).toBe(
      "wrote 1 run to evals/__fixtures__/refund.fixture.json\n",
    );
    expect((await cli(["import", "trace.json", "--case", "refund", "--append"], dir, io)).out).toMatch(
      /^appended 1 run/,
    );
    const f = JSON.parse(readFileSync(join(dir, "evals/__fixtures__/refund.fixture.json"), "utf8"));
    expect(f.runs).toHaveLength(2);
    expect(f.case_hash).toMatch(/^sha256:/);
    const r = await cli(["run", "--mode", "rescore", "--grep", "refund"], dir);
    expect(r.out).toMatch(/PASS refund/);
    expect((await cli(["import", "trace.json", "--case", "ghost"], dir)).out).toMatch(
      /^wrote case ghost to evals\/ghost\.yaml/,
    );
    expect((await cli(["import", "trace.json", "--case", "ghost", "--out", "g.json"], dir, io)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "g.json"), "utf8")).id).toBe("ghost");
    expect((await cli(["import", "trace.json"], dir)).err).toMatch(/needs --case/);
    expect((await cli(["import"], dir)).code).toBe(2);
  });
});

describe("migrate", () => {
  const OLD = `# refund cases
defaults:
  pass_threshold: 4
cases:
  - id: refund
    input: x
    pass_threshold: 0.8
    expect:
      tools:
        calls:
          - name: issue_refund # the refund
            match: all
            args: { amount: { lte: 100 }, kind: { type: string }, meta: { path: { "$.a": 1 } }, tags: { length: 2 } }
            error: { contains: boom }
          - { name: lookup, nth: 2 }
        order: [{ before: lookup, after: issue_refund }]
      budget: { tokens: { max: 2000 }, cost_usd: 0.01 }
      output: { any_of: [{ schema: { type: object } }, { not: { exists: true } }] }
      error: { contains: timeout }
      custom: [{ use: no-pii }, { use: max-words, with: { max: 80 } }]
`;

  it("rewrites cases in block style; key order survives, comments do not", () => {
    const { text, notes } = migrateCaseText(OLD);
    expect(text).toBe(`defaults:
  min_passes: 4
cases:
  - id: refund
    input: x
    pass_threshold: 0.8
    expect:
      tools:
        calls:
          - tool_name: issue_refund
            which: all
            args:
              amount:
                lte: 100
              kind:
                is: string
              meta:
                jsonpath:
                  $.a: 1
              tags:
                len: 2
            error:
              message:
                contains: boom
          - tool_name: lookup
            which: 2
        in_order:
          - lookup
          - issue_refund
      budget:
        tokens: 2000
        cost_usd: 0.01
      output:
        any_of:
          - json_schema:
              type: object
          - not:
              exists: true
      error:
        message:
          contains: timeout
      use:
        - no-pii
        - max-words:
            max: 80
`);
    // Core re-reads the written text as exactly the migrated value.
    expect(migrateCaseText(text).notes.changes).toEqual([]);
    expect(loadYaml(text).value).toMatchObject({ defaults: { min_passes: 4 }, cases: [{ pass_threshold: 0.8 }] });
    expect(notes.warnings).toEqual([
      "cases[0].expect.tools.in_order: was order (first calls only); in_order matches any subsequence, review it",
      'cases[0].expect.output.any_of[1].not.exists: exists: true now accepts null; add { not: { is: "null" } } if null must fail',
    ]);
    expect(migrateCaseText("input: x\n").notes.changes).toEqual([]);
    expect(migrateCaseText("# kept\ninput: x\n").text).toBe("# kept\ninput: x\n");
    // 4.0 is a fraction as written, so it is not a run count.
    expect(migrateCaseText("pass_threshold: 4.0\ninput: x\n").notes.changes).toEqual([]);
    expect(migrateCaseText("pass_threshold: 4 # runs\ninput: x\n").text).toBe("min_passes: 4\ninput: x\n");
    expect(() => migrateCaseText("input: [x\n", "a.yaml")).toThrow(SpecError);
  });

  it("migrates files, renames old fixtures, and supports --check", async () => {
    const old = {
      version: 1,
      case: "refund",
      recorded_at: "2026-01-01T00:00:00Z",
      runs: [
        {
          output: "ok",
          error: "boom",
          meta: { a: 1 },
          events: [
            {
              type: "model_call",
              model: "m",
              input_tokens: 10,
              output_tokens: 2,
              cache_read_tokens: 5,
              cost: 0.1,
              stop_reason: "end",
            },
            { type: "tool_call", name: "t", id: "c", error: "bad" },
            { type: "message", role: "user", content: "hi" },
          ],
        },
      ],
    };
    const dir = project({
      "evals/refund.yaml": OLD,
      "evals/__fixtures__/refund.json": JSON.stringify(old),
      "evals/__fixtures__/other.json": "{}",
      "evals/__fixtures__/junk.json": "{",
    });
    const check = await cli(["migrate", "--check"], dir);
    expect(check.code).toBe(1);
    expect(check.out).toContain(
      "would migrate evals/__fixtures__/refund.json -> evals/__fixtures__/refund.fixture.json",
    );
    expect(check.out).toContain("2 files to migrate");
    const r = await cli(["migrate"], dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("2 files migrated\n");
    expect(existsSync(join(dir, "evals/__fixtures__/refund.json"))).toBe(false);
    const f = JSON.parse(readFileSync(join(dir, "evals/__fixtures__/refund.fixture.json"), "utf8"));
    expect(f.runs[0].trajectory.events[0].usage).toEqual({
      input_tokens: 15,
      output_tokens: 2,
      cache_read_tokens: 5,
      cost_usd: 0.1,
    });
    const again = await cli(["migrate", "--check"], dir);
    expect(again.out).not.toContain("would migrate");
    expect(again.code).toBe(0);
    expect((await cli(["validate"], dir)).code).toBe(0);
  });

  it("reports what needs a manual fix", async () => {
    const dir = project({ "evals/a.yaml": "input: x\nexpect: { output: { regex: '(?=a)' } }\n" });
    const r = await cli(["migrate"], dir);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/needs a manual fix: evals\/a\.yaml:2:\d+ expect\.output\.regex/);
    const bad = project({ "evals/t.yaml": "input: x\nexpect:\n\ttools: {}\n" });
    const t = await cli(["migrate"], bad);
    expect(t.code).toBe(1);
    expect(t.out).toContain("needs a manual fix: evals/t.yaml:3:1 (root): tabs are not allowed");
  });

  it("converts fixtures", () => {
    const f = migrateFixture({ case: "c", runs: [{ events: [{ type: "tool_call", name: "t" }] }] });
    expect(f).toEqual({
      $schema: "https://getviewport.com/schemas/evals/fixture/v1.json",
      id: "c",
      runs: [
        {
          trajectory: {
            $schema: "https://getviewport.com/schemas/trajectory/v1.json",
            events: [{ type: "tool_call", tool_name: "t" }],
          },
        },
      ],
    });
  });
});

describe("conformance (hidden)", () => {
  it("emits one line per vector", async () => {
    const root = join(import.meta.dirname, "../../../spec/conformance");
    const r = await cli(["conformance", "--emit", root], "/");
    const lines = r.out.trim().split("\n");
    expect(lines.length).toBeGreaterThan(50);
    expect(JSON.parse(lines[0] as string)).toHaveProperty("id");
    const check = await cli(["conformance", root], "/");
    expect(check.out).toMatch(/(\d+) of \1 vectors match\n$/);
    expect(check.code).toBe(0);
  }, 30_000); // runs all ~400 vectors twice; shared CI runners take several seconds
});

describe("accept helpers", () => {
  it("rounds up to two significant digits", () => {
    expect([roundUp2(0.00492), roundUp2(1234), roundUp2(0), roundUp2(0.0015)]).toEqual([0.005, 1300, 0, 0.0015]);
  });
});
