/**
 * Cost from usage. Prices are data (spec/pricing/v1.json, embedded by codegen) so both languages agree; users
 * override or add models in config. Reported `usage.cost_usd` always wins over the table.
 */
import type { ModelCallEvent, Trajectory } from "@viewportai/core";
import { PRICING } from "./generated/spec.js";
import { modelCalls } from "./trajectory.js";

/** USD per one million tokens. A missing cache price falls back to the input price. */
export interface ModelPrice {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

/** The bundled table, flattened across providers. */
export const DEFAULT_PRICES: PriceTable = Object.freeze(
  Object.assign({}, ...Object.values(PRICING.providers).map((p) => p.models as Record<string, ModelPrice>)) as Record<
    string,
    ModelPrice
  >,
);

/** Merge user prices over the bundled table. */
export const mergePrices = (
  overrides?: Readonly<Record<string, ModelPrice>>,
  base: PriceTable = DEFAULT_PRICES,
): PriceTable => ({
  ...base,
  ...(overrides ?? {}),
});

/**
 * Exact model id, then the id with a leading `provider/` segment removed, then the longest table key that is a
 * prefix. Case-insensitive.
 */
export function findPrice(model: string, table: PriceTable): ModelPrice | undefined {
  const lower = model.toLowerCase();
  const stripped = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const entries = Object.entries(table).map(([k, v]) => [k.toLowerCase(), v] as const);
  for (const candidate of [lower, stripped]) {
    const hit = entries.find(([k]) => k === candidate);
    if (hit) return hit[1];
  }
  let best: { len: number; price: ModelPrice } | undefined;
  for (const candidate of [lower, stripped]) {
    for (const [k, v] of entries) {
      if (candidate.startsWith(k) && (best === undefined || k.length > best.len)) best = { len: k.length, price: v };
    }
  }
  return best?.price;
}

/** Cost of one model call, or undefined when it reports none and the model has no price. */
export function callCost(e: ModelCallEvent, table: PriceTable): number | undefined {
  const u = e.usage ?? {};
  if (typeof u.cost_usd === "number") return u.cost_usd;
  const p = findPrice(e.model, table);
  if (!p) return undefined;
  const input = u.input_tokens ?? 0;
  const read = u.cache_read_tokens ?? 0;
  const write = u.cache_write_tokens ?? 0;
  const uncached = Math.max(0, input - read - write);
  return (
    (uncached * p.input +
      read * (p.cache_read ?? p.input) +
      write * (p.cache_write ?? p.input) +
      (u.output_tokens ?? 0) * p.output) /
    1_000_000
  );
}

export interface CostSummary {
  usd: number;
  /** Models with no reported cost and no price, in first-seen order. */
  unpriced: string[];
}

export function trajectoryCost(t: Pick<Trajectory, "events">, table: PriceTable): CostSummary {
  let usd = 0;
  const unpriced: string[] = [];
  for (const m of modelCalls(t)) {
    const c = callCost(m, table);
    if (c === undefined) {
      if (!unpriced.includes(m.model)) unpriced.push(m.model);
    } else usd += c;
  }
  return { usd: roundUsd(usd), unpriced };
}

/** Round half up to 10 decimals, identically in both languages, so float noise never reaches a verdict. */
export const roundUsd = (x: number): number => Math.floor(x * 1e10 + 0.5) / 1e10;
