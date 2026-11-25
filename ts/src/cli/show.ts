/** `viewport-evals show <fixture>`: a recorded run as a tree of agents, model calls, tools and approvals. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type Event, formatValue, type Trajectory } from "@viewportai/core";
import { loadConfig } from "../config.js";
import { parseFixture } from "../fixture.js";
import { usd } from "../messages.js";
import { callCost, type PriceTable, trajectoryCost } from "../pricing.js";
import { statsLine } from "../report/format.js";
import { latencyMs, modelCalls, tokenTotals, toolNames } from "../trajectory.js";
import { parse } from "./args.js";
import { type CliIo, EXIT, UsageError } from "./io.js";

export const SHOW_HELP = `Usage: viewport-evals show <fixture.json> [--run <n>] [--config <path>]

Print a recorded run as a tree: agents, model calls, tools, approvals, skills and cost.
`;

const ms = (n: number | undefined): string => (n === undefined ? "" : `  ${Math.round(n)}ms`);
const err = (e: { type: string; message: string } | null | undefined): string => (e ? `${e.type}: ${e.message}` : "");

/** One line for one event. */
export function eventLine(e: Event, prices: PriceTable): string {
  switch (e.type) {
    case "agent":
      return `agent ${e.name}${e.error ? `  error ${err(e.error)}` : ""}${ms(e.latency_ms)}`;
    case "model_call": {
      const u = e.usage ?? {};
      const cost = callCost(e, prices);
      const tokens = `${u.input_tokens ?? 0} in / ${u.output_tokens ?? 0} out`;
      return `model ${e.model}  ${tokens}${ms(e.latency_ms)}${cost === undefined ? "" : `  ${usd(cost)}`}${e.error ? `  error ${err(e.error)}` : ""}`;
    }
    case "tool_call": {
      const outcome = e.error ? `error ${err(e.error)}` : formatValue(e.result);
      return `tool ${e.tool_name} ${formatValue(e.args ?? {})} -> ${outcome}${ms(e.latency_ms)}`;
    }
    case "approval":
      return `approval ${e.tool_name ?? "?"} ${e.decision}${e.status ? ` -> ${e.status}` : ""}${e.decided_by ? ` by ${e.decided_by}` : ""}`;
    case "skill_load":
      return `skill ${e.skill} ${e.status ?? "loaded"}${e.tokens === undefined ? "" : ` (${e.tokens} tokens)`}`;
    case "skill_unload":
      return `skill ${e.skill} unloaded${e.reason ? ` (${e.reason})` : ""}`;
    case "handoff":
      return `handoff ${e.from_agent ?? "?"} -> ${e.to_agent}`;
    case "message":
      return `message ${e.role}: ${formatValue((e as { content?: unknown }).content)}`;
    default: {
      const { type, id: _i, parent_id: _p, ...rest } = e as Event & Record<string, unknown>;
      return `${type} ${formatValue(rest)}`;
    }
  }
}

/** The tree lines for one trajectory: children under their `parent_id`, in event order. */
export function treeLines(t: Trajectory, prices: PriceTable): string[] {
  const ids = new Set(t.events.flatMap((e) => (e.id === undefined ? [] : [e.id])));
  const children = new Map<string | undefined, Event[]>();
  for (const e of t.events) {
    const parent = e.parent_id !== undefined && ids.has(e.parent_id) && e.parent_id !== e.id ? e.parent_id : undefined;
    children.set(parent, [...(children.get(parent) ?? []), e]);
  }
  const out: string[] = [];
  const seen = new Set<Event>();
  const walk = (parent: string | undefined, depth: number) => {
    for (const e of children.get(parent) ?? []) {
      if (seen.has(e)) continue;
      seen.add(e);
      out.push(`${"  ".repeat(depth)}${eventLine(e, prices)}`);
      if (e.id !== undefined) walk(e.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return out;
}

export function showFixture(text: string, path: string, prices: PriceTable, only?: number): string {
  const f = parseFixture(text, path);
  const head = [`${f.id}`];
  if (f.recorded_at) head.push(`recorded ${f.recorded_at}`);
  if (f.recorder) head.push(`by ${f.recorder.language} ${f.recorder.package} ${f.recorder.version}`);
  const lines = [head.join("  ")];
  if (only !== undefined && (only < 1 || only > f.runs.length))
    throw new UsageError(`--run ${only}: the fixture has ${f.runs.length} run(s)`);
  f.runs.forEach((run, i) => {
    if (only !== undefined && only !== i + 1) return;
    const t = run.trajectory;
    const cost = trajectoryCost(t, prices);
    const stats = {
      tools: toolNames(t),
      model_calls: modelCalls(t).length,
      tokens: tokenTotals(t).tokens,
      cost_usd: cost.unpriced.length ? null : cost.usd,
      latency_ms: latencyMs(t),
    };
    const replay =
      run.exchanges === undefined ? "trajectory only (rescore)" : `${run.exchanges.length} recorded exchanges`;
    lines.push("", `run ${i + 1} of ${f.runs.length}  ${replay}`);
    lines.push(...treeLines(t, prices).map((l) => `  ${l}`));
    if (t.error) lines.push(`  error: ${err(t.error)}`);
    if (t.output !== undefined) lines.push(`  output: ${formatValue(t.output)}`);
    lines.push(`  ${statsLine(stats)}${stats.latency_ms > 0 ? ` | ${Math.round(stats.latency_ms)}ms` : ""}`);
  });
  const judgments = Object.keys(f.judgments ?? {}).length;
  if (judgments) lines.push("", `${judgments} cached judgment${judgments === 1 ? "" : "s"}`);
  return `${lines.join("\n")}\n`;
}

export async function showCommand(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    run: { type: "string" },
    config: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.stdout.write(SHOW_HELP);
    return EXIT.ok;
  }
  if (positionals.length !== 1) throw new UsageError("show takes exactly one fixture path");
  const path = resolve(io.cwd, positionals[0] as string);
  const config = await loadConfig(values.config, { cwd: io.cwd, env: io.env });
  const only = values.run === undefined ? undefined : Number(values.run);
  if (only !== undefined && !Number.isInteger(only))
    throw new UsageError(`--run must be a run number, got "${values.run}"`);
  io.stdout.write(showFixture(await readFile(path, "utf8"), positionals[0] as string, config.prices, only));
  return EXIT.ok;
}
