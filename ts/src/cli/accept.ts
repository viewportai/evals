/**
 * `--accept`: fill `~` placeholders in `expect` from what a run actually did, then let the diff be the review.
 * Fills `<group>.exactly` (tools, agents, skills, handoffs, approvals, gated), `model_calls`, and `budget.*` rounded up with
 * headroom. Never touches a value that is written. Every other byte survives: core's loader locates each `~`, the
 * value is spliced in as flow YAML, and the result is re-parsed and checked. Same bytes as Python's `_accept.py`.
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type AgentEvent,
  deepEqual,
  eventsOf,
  isPlainObject,
  type PathSegment,
  type Trajectory,
} from "@viewportai/core";
import { loadYaml } from "@viewportai/core/yaml";
import type { LoadedCase } from "../case/load.js";
import { type PriceTable, trajectoryCost } from "../pricing.js";
import type { Verdict } from "../run/runner.js";
import {
  approvalRequests,
  gatedEvents,
  latencyMs,
  loadedSkills,
  modelCalls,
  tokenTotals,
  toolNames,
} from "../trajectory.js";
import { flowValue } from "./yaml-write.js";

export interface AcceptResult {
  /** Absolute path of the rewritten file. */
  file: string;
  /** Dotted paths that were filled, e.g. `refund.expect.tools.exactly`. */
  filled: string[];
}

export interface AcceptOptions {
  /** Fraction added to budgets before rounding up. Default 0.2. */
  headroom?: number;
  prices: PriceTable;
}

/** Round up to two significant digits: 0.00492 -> 0.005, 1234 -> 1300. */
export function roundUp2(x: number): number {
  if (x <= 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(x)) - 1);
  return Number((Math.ceil(x / step - 1e-9) * step).toPrecision(2));
}

const names = (xs: ReadonlyArray<string | undefined>): string[] => xs.filter((x): x is string => x !== undefined);

const SEQUENCES: Readonly<Record<string, (t: Trajectory) => string[]>> = {
  tools: toolNames,
  agents: (t) => names(eventsOf(t, "agent").map((e) => (e as AgentEvent).name)),
  skills: (t) => names(loadedSkills(t).map((s) => s.skill)),
  handoffs: (t) => names(eventsOf(t, "handoff").map((h) => h.to_agent)),
  approvals: (t) => approvalRequests(t).map((r) => r.tool_name),
  gated: (t) => names(gatedEvents(t).map((a) => a.tool_name)),
};

/** What each placeholder path becomes for one trajectory; undefined when it cannot be known (unpriced cost). */
export function placeholderValues(t: Trajectory, options: AcceptOptions): Map<string, unknown> {
  const up = (x: number) => Math.ceil(x * (1 + (options.headroom ?? 0.2)) - 1e-9);
  const tokens = tokenTotals(t);
  const cost = trajectoryCost(t, options.prices);
  const out = new Map<string, unknown>();
  for (const [group, pick] of Object.entries(SEQUENCES)) out.set(`${group}.exactly`, pick(t));
  out.set("model_calls", modelCalls(t).length);
  out.set("budget.tokens", up(tokens.tokens));
  out.set("budget.input_tokens", up(tokens.input_tokens));
  out.set("budget.output_tokens", up(tokens.output_tokens));
  out.set("budget.latency_ms", up(latencyMs(t)));
  if (!cost.unpriced.length) out.set("budget.cost_usd", roundUp2(cost.usd * (1 + (options.headroom ?? 0.2))));
  return out;
}

export interface Fill {
  path: readonly PathSegment[];
  value: unknown;
}

/** A null placeholder as written: `~`, `null` (any case core reads as null), then the end of the scalar. */
const NULL_TOKEN = /^(?:~|null|Null|NULL)(?=[ \r\n,\]}]|$)/;
/** An empty value (`key:` with nothing after it but spaces or a comment). */
const EMPTY = /^ *(?:#|\r?\n|$)/;

/**
 * Write each fill's value in place of the null placeholder at its path, editing only those bytes. A path whose value
 * is not null, not written as `~`, `null` or nothing (an alias, a tag, an anchor), or missing is left alone.
 * Returns the new text and the indexes of the fills applied. The result is re-parsed with core and must equal the
 * original value with exactly those fills set.
 */
export function fillPlaceholders(
  text: string,
  fills: readonly Fill[],
  file?: string,
): { text: string; filled: number[] } {
  const doc = loadYaml(text, file !== undefined ? { file } : {});
  // Core reports positions in the text after dropping one leading BOM and reading CRLF as LF: map them back.
  const starts = [text.startsWith("\uFEFF") ? 1 : 0];
  for (let i = starts[0] as number; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const offsetOf = (line: number, column: number): number => {
    let i = starts[line - 1] as number;
    for (let c = 1; c < column; c++) i += (text.codePointAt(i) as number) > 0xffff ? 2 : 1;
    return i;
  };
  const edits: Array<{ at: number; length: number; insert: string; index: number }> = [];
  fills.forEach((fill, index) => {
    if (!holdsNull(doc.value, fill.path)) return;
    const pos = doc.locate(fill.path);
    if (pos === undefined) return;
    const at = offsetOf(pos.line, pos.column);
    const token = NULL_TOKEN.exec(text.slice(at, at + 5));
    if (token && precededByIndicator(text, at))
      edits.push({ at, length: token[0].length, insert: flowValue(fill.value), index });
    else if ((text[at - 1] === ":" || text[at - 1] === "-") && EMPTY.test(text.slice(at)))
      edits.push({ at, length: 0, insert: ` ${flowValue(fill.value)}`, index });
  });
  // From the end backwards, so earlier offsets stay valid.
  edits.sort((a, b) => b.at - a.at);
  let out = text;
  for (const e of edits) out = out.slice(0, e.at) + e.insert + out.slice(e.at + e.length);
  const filled = edits.map((e) => e.index).sort((a, b) => a - b);
  const expected = structuredClone(doc.value);
  for (const i of filled) setIn(expected, (fills[i] as Fill).path, (fills[i] as Fill).value);
  const again = loadYaml(out, file !== undefined ? { file } : {});
  if (!deepEqual(again.value, expected))
    throw new Error(
      `accept: filling ${file ?? "the document"} changed more than its placeholders; nothing was written`,
    );
  return { text: out, filled };
}

function holdsNull(root: unknown, path: readonly PathSegment[]): boolean {
  let node = root;
  for (const seg of path) {
    if (Array.isArray(node) && typeof seg === "number" && seg < node.length) node = node[seg];
    else if (isPlainObject(node) && typeof seg === "string" && Object.hasOwn(node, seg)) node = node[seg];
    else return false;
  }
  return node === null;
}

function setIn(root: unknown, path: readonly PathSegment[], value: unknown): void {
  let node = root as Record<PathSegment, unknown>;
  for (const seg of path.slice(0, -1)) node = node[seg] as Record<PathSegment, unknown>;
  node[path[path.length - 1] as PathSegment] = structuredClone(value);
}

/** The placeholder follows `key:`, `-`, `,`, `[` or `{` (across spaces and line breaks), so no tag or anchor is on it. */
function precededByIndicator(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (text[i] === " " || text[i] === "\n" || text[i] === "\r")) i--;
  return i >= 0 && ":-,[{".includes(text[i] as string);
}

/** Fill placeholders for every verdict that has a run with a trajectory. Returns one entry per rewritten file. */
export async function acceptPlaceholders(
  cases: readonly LoadedCase[],
  verdicts: readonly Verdict[],
  options: AcceptOptions,
): Promise<AcceptResult[]> {
  const byId = new Map(cases.map((lc) => [lc.case.id, lc]));
  const byFile = new Map<string, Array<{ lc: LoadedCase; t: Trajectory }>>();
  for (const v of verdicts) {
    const lc = byId.get(v.id);
    const t = v.runs[0]?.trajectory;
    if (!lc || !t) continue;
    const file = resolve(lc.file);
    byFile.set(file, [...(byFile.get(file) ?? []), { lc, t }]);
  }
  const results: AcceptResult[] = [];
  for (const [file, entries] of byFile) {
    const text = await readFile(file, "utf8");
    const value = loadYaml(text, { file }).value;
    const suite = isPlainObject(value) && Array.isArray(value.cases);
    const fills: Fill[] = [];
    const labels: string[] = [];
    for (const { lc, t } of entries) {
      const base: PathSegment[] = suite ? ["cases", lc.index, "expect"] : ["expect"];
      for (const [path, v] of placeholderValues(t, options)) {
        if (v === undefined) continue;
        fills.push({ path: [...base, ...path.split(".")], value: v });
        labels.push(`${lc.case.id}.expect.${path}`);
      }
    }
    const result = fillPlaceholders(text, fills, file);
    if (result.filled.length) {
      await writeFile(file, result.text);
      results.push({ file, filled: result.filled.map((i) => labels[i] as string) });
    }
  }
  return results;
}
