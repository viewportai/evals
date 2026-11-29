import "../src/vitest/setup.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpecIssue, Trajectory } from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  type Invariant,
  InvariantLoadError,
  loadInvariants,
  loadInvariantsSync,
  parseCaseFile,
  parseInvariantsFile,
  Trace,
  violations,
} from "../src/index.js";
import { eventTime } from "../src/invariants/evaluate.js";
import { invariantListIssues } from "../src/invariants/validate.js";
import { viewportMatchers } from "../src/vitest/matchers.js";

// The shared invariant/v1 vectors (seeded by HITL, now owned by core). Skipped when neither checkout is present.
const WORKSPACE = join(import.meta.dirname, "..", "..", "..");
const HITL =
  [
    join(WORKSPACE, "core", "spec", "conformance", "invariants"),
    join(WORKSPACE, "hitl", "spec", "conformance", "invariants"),
  ].find((d) => existsSync(d)) ?? join(WORKSPACE, "core", "spec", "conformance", "invariants");

interface SeedCase {
  name: string;
  invariants: Invariant[];
  trajectory_events: Array<Record<string, unknown>>;
  expect: Array<{ name: string; status: "pass" | "fail"; first_violation?: number }>;
}
interface InvalidCase {
  name: string;
  invariants: unknown[];
  issues: Array<{ path: string; code: string; suggestion?: string }>;
}
const yamlIn = (dir: string) =>
  readdirSync(dir)
    .filter((n) => n.endsWith(".yaml"))
    .sort()
    .map((n) => [n, loadYaml(readFileSync(join(dir, n), "utf8"), { file: n }).value] as const);

describe.skipIf(!existsSync(HITL))("shared invariant/v1 vectors (core/spec/conformance/invariants)", () => {
  if (!existsSync(HITL)) {
    it.skip("skipped: neither the core nor the hitl checkout is next to evals", () => {});
    return;
  }
  for (const [file, doc] of yamlIn(HITL)) {
    for (const c of (doc as { cases: SeedCase[] }).cases) {
      it(`${file}: ${c.name}`, () => {
        const t = { events: c.trajectory_events } as unknown as Trajectory;
        const found = violations(c.invariants, t);
        const got = c.invariants.map((inv) => {
          const first = found.find((v) => v.invariant === inv.name);
          return first
            ? { name: inv.name, status: "fail", first_violation: first.index }
            : { name: inv.name, status: "pass" };
        });
        expect(got).toEqual(c.expect);
      });
    }
  }
  for (const [file, doc] of yamlIn(join(HITL, "invalid"))) {
    for (const c of (doc as { cases: InvalidCase[] }).cases) {
      it(`invalid/${file}: ${c.name}`, () => {
        // Compare the keys each expected issue lists (path, code, and suggestion where the vector pins one).
        const issues = invariantListIssues(c.invariants, "invariants").map((i: SpecIssue, n) =>
          Object.fromEntries(Object.keys(c.issues[n] ?? { path: 0, code: 0 }).map((k) => [k, i[k as keyof SpecIssue]])),
        );
        expect(issues).toEqual(c.issues);
      });
    }
  }
});

// ---------------------------------------------------------------- in-code API

const dir = mkdtempSync(join(tmpdir(), "evals-invariants-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name: string, text: string): string => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

const trajectory: Trajectory = {
  events: [
    { type: "model_call", model: "m" },
    { type: "approval", decision: "ask", status: "approved", tool_name: "send_email", call_id: "c1" },
    { type: "tool_call", tool_name: "send_email", call_id: "c1", args: { to: "a@example.com" } },
    { type: "tool_call", tool_name: "send_email", call_id: "c2", args: { to: "b@example.com" } },
  ],
} as Trajectory;

const approvalFirst: Invariant = {
  name: "approval before any send",
  each: { tool: "send_*" },
  after: { approval: { tool: "send_*", status: ["approved", "allowed"] } },
  same: "$.call_id",
};
const neverDelete: Invariant = { name: "never delete", never: { tool: "delete_account" } };

describe("t.upholds / t.violations / toUphold", () => {
  const t = new Trace(trajectory);

  it("upholds returns a Check that explains the failure", () => {
    const check = t.upholds([approvalFirst, neverDelete]);
    expect(check.passed).toBe(false);
    expect(check.assertions.map((a) => [a.name, a.passed])).toEqual([
      ["invariants.approval before any send", false],
      ["invariants.never delete", true],
    ]);
    expect(check.message).toBe(
      'invariants.approval before any send: events[3] send_email({"to":"b@example.com"}) has no earlier ' +
        '{"approval":{"status":["approved","allowed"],"tool":"send_*"}} with the same $.call_id; nearest: events[1] ' +
        'approval of send_email: approved ($.call_id is "c1", not "c2")',
    );
    expect(t.upholds(neverDelete)).toMatchObject({ passed: true, message: "passed" });
  });

  it("violations lists each offending event", () => {
    expect(t.violations(approvalFirst)).toEqual([
      expect.objectContaining({ invariant: "approval before any send", index: 3 }),
    ]);
    expect(t.violations([neverDelete])).toEqual([]);
    expect(
      violations(neverDelete, { events: [{ type: "tool_call", tool_name: "delete_account" }] } as Trajectory),
    ).toHaveLength(1);
  });

  it("rejects an invalid invariant with positioned paths", () => {
    const bad = { name: "x", each: { tool: "a" } } as unknown as Invariant;
    expect(() => t.upholds(bad)).toThrow(InvariantLoadError);
    try {
      t.violations([neverDelete, neverDelete]);
      expect.unreachable();
    } catch (err) {
      expect((err as InvariantLoadError).issues.map((i) => [i.path, i.code])).toEqual([
        ["invariants[1].name", "duplicate_name"],
      ]);
    }
  });

  it("toUphold passes, fails and supports .not", () => {
    const pass = viewportMatchers.toUphold(t, neverDelete);
    expect(pass.pass).toBe(true);
    expect(pass.message()).toBe("expected a violation, but every invariant held: invariants.never delete");
    const fail = viewportMatchers.toUphold(trajectory, approvalFirst);
    expect(fail.pass).toBe(false);
    expect(fail.message()).toContain("events[3] send_email");
    expect(t).toUphold(neverDelete);
    expect(t).not.toUphold(approvalFirst);
  });

  it("an empty trace upholds nothing by accident: upholds and violations throw evals.nothing_captured", () => {
    const empty = new Trace({ events: [] } as unknown as Trajectory);
    expect(() => empty.upholds(neverDelete)).toThrow(expect.objectContaining({ code: "evals.nothing_captured" }));
    expect(() => empty.violations(neverDelete)).toThrow(expect.objectContaining({ code: "evals.nothing_captured" }));
    expect(() => expect(empty).toUphold(neverDelete)).toThrow(/no model calls were captured/);
    const allowed = new Trace({ events: [] } as unknown as Trajectory, { allowEmpty: true });
    expect(allowed.upholds(neverDelete).passed).toBe(true);
    expect(allowed.violations(neverDelete)).toEqual([]);
  });

  it("an each that matched no event passes, and message and the matcher text say so", () => {
    const texts: Invariant = { name: "texts after approval", each: { tool: "send_sms" }, after: { approval: {} } };
    const note =
      'note invariants.texts after approval: each {"tool":"send_sms"} matched no event in this run, so nothing was checked';
    const check = t.upholds([texts, neverDelete]);
    expect(check.passed).toBe(true);
    expect(check.message).toBe(`passed\n${note}`);
    expect(viewportMatchers.toUphold(t, texts).message()).toBe(
      `expected a violation, but every invariant held: invariants.texts after approval\n${note}`,
    );
    const failing = t.upholds([approvalFirst, texts]);
    expect(failing.message.split("\n")).toEqual([
      expect.stringMatching(/^invariants\.approval before any send: /),
      note,
    ]);
  });

  it("meets() evaluates expect.invariants, with { file } relative to the working directory", async () => {
    const policy = write(
      "meets-policy.yaml",
      "invariants:\n  - { name: never delete, never: { tool: delete_account } }\n",
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    try {
      const check = await t.meets({ invariants: { file: "meets-policy.yaml" } });
      expect(check.assertions.map((a) => a.name)).toEqual(["invariants.never delete"]);
      await expect(t.meets({ invariants: [{ file: "missing.yaml" }] })).rejects.toMatchObject({
        issues: [{ path: "expect.invariants[0].file", code: "file_missing" }],
      });
    } finally {
      cwd.mockRestore();
    }
    expect(policy).toBeTruthy();
  });
});

// ---------------------------------------------------------------- policy files

const POLICY = `# A HITL policy: only invariants: is read.
version: 1
rules:
  refunds: { allow: lookup_order }
invariants:
  - name: approval before any send
    each: { tool: "send_*" }
    after: { approval: { tool: "send_*", status: [approved, allowed] } }
    same: $.call_id
  - name: grant first
    each: { tool: send_sms }
    after: { tool: record_grant }
`;

describe("loadInvariants", () => {
  it("reads the invariants of a policy file and warns on uncorrelated after", async () => {
    const path = write("policy.yaml", POLICY);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const list = await loadInvariants(path);
      expect(list.map((i) => i.name)).toEqual(["approval before any send", "grant first"]);
      expect(loadInvariantsSync(path)).toEqual(list);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0]).toEqual([
        `${path}:10:5 invariants[1]: after has no same: one earlier event covers every later guarded event`,
        { type: "ViewportEvalsWarning", code: "invariant.uncorrelated" },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports positioned issues for an invalid file", () => {
    const view = (text: string) => {
      try {
        parseInvariantsFile(text, "p.yaml");
        return [];
      } catch (err) {
        return (err as InvariantLoadError).issues.map((i) => ({
          path: i.path,
          code: i.code,
          line: i.line,
          column: i.column,
        }));
      }
    };
    expect(view("rules: {}\n")).toEqual([{ path: "invariants", code: "required", line: 1, column: 1 }]);
    expect(view("- a\n")).toEqual([{ path: "", code: "type", line: 1, column: 1 }]);
    expect(view("invariants: {}\n")).toEqual([{ path: "invariants", code: "type", line: 1, column: 13 }]);
    expect(view("invariants:\n  - { name: x, each: { tool: a } }\n")).toEqual([
      { path: "invariants[0]", code: "operator_missing", line: 2, column: 5 },
    ]);
  });
});

describe("case files with invariants", () => {
  it("inlines { file } references relative to the case file, with policy-file warnings", () => {
    write("refs-policy.yaml", POLICY);
    const caseFile = join(dir, "refs.yaml");
    const [loaded] = parseCaseFile(
      `input: x
expect:
  invariants:
    - { file: refs-policy.yaml }
    - { name: never delete, never: { tool: delete_account } }
  agents:
    within:
      support:
        invariants: { file: refs-policy.yaml }
`,
      caseFile,
    );
    const names = (loaded?.case.expect?.invariants as Invariant[]).map((i) => i.name);
    expect(names).toEqual(["approval before any send", "grant first", "never delete"]);
    const within = (loaded?.case.expect?.agents as { within: Record<string, { invariants: Invariant[] }> }).within;
    expect(within.support?.invariants).toHaveLength(2);
    expect(loaded?.warnings?.map((w) => [w.file, w.line, w.code])).toEqual([
      [join(dir, "refs-policy.yaml"), 10, "invariant.uncorrelated"],
      [join(dir, "refs-policy.yaml"), 10, "invariant.uncorrelated"],
    ]);
  });

  it("reports issues inside a referenced file at their own file and line, and duplicate names across files", () => {
    write("bad-policy.yaml", "invariants:\n  - { name: x, never: { tool: a }, extra: 1 }\n");
    write("dup-policy.yaml", "invariants:\n  - { name: never delete, never: { tool: b } }\n");
    const issues = (text: string) => {
      try {
        parseCaseFile(text, join(dir, "c.yaml"));
        return [];
      } catch (err) {
        return (err as InvariantLoadError).issues.map((i) => [i.file, i.path, i.code, i.line]);
      }
    };
    expect(issues("input: x\nexpect:\n  invariants: { file: bad-policy.yaml }\n")).toEqual([
      [join(dir, "bad-policy.yaml"), "invariants[0].extra", "unknown_key", 2],
    ]);
    expect(
      issues(
        "input: x\nexpect:\n  invariants:\n    - { name: never delete, never: { tool: a } }\n    - { file: dup-policy.yaml }\n",
      ),
    ).toEqual([[join(dir, "c.yaml"), "expect.invariants", "duplicate_name", 4]]);
  });

  it("rejects a suite invariant redefined by a case with different rules", () => {
    const text = `defaults:
  expect:
    invariants: [{ name: never delete, never: { tool: a } }]
cases:
  - id: c1
    input: x
    expect:
      invariants: [{ name: never delete, never: { tool: b } }]
`;
    expect(() => parseCaseFile(text, "s.yaml")).toThrow(/defined twice/);
  });
});

describe("event times", () => {
  it.each([
    ["2026-11-25T10:00:00Z", Date.UTC(2026, 10, 25, 10)],
    ["2026-11-25T10:00:00.1239Z", Date.UTC(2026, 10, 25, 10, 0, 0, 123)],
    ["2026-11-25T05:30:00-04:30", Date.UTC(2026, 10, 25, 10)],
    ["2024-02-29T00:00:00+00:00", Date.UTC(2024, 1, 29)],
    ["1969-12-31T23:59:59.999Z", -1],
    ["2023-02-29T00:00:00Z", undefined],
    ["2026-13-01T00:00:00Z", undefined],
    ["2026-11-25T24:00:00Z", undefined],
    ["2026-11-25T10:00:00+24:00", undefined],
    ["2026-11-25 10:00:00Z", undefined],
    [1764064800000, undefined],
  ])("%s", (started_at, want) => {
    expect(eventTime({ started_at })).toBe(want);
  });
});
