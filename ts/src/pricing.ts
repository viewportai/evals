import type { ModelCallEvent, Trajectory } from "./trajectory.js";
import { modelCalls } from "./trajectory.js";

/** USD per one million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

export type PriceTable = Record<string, ModelPrice>;

/**
 * Built-in defaults: Anthropic first-party list prices as of November 2026.
 * Prices change. Treat this as a starting point and override it in config with
 * `pricing: { "my-model": { input, output } }`. Your entries take precedence.
 * OpenAI and other providers are intentionally not bundled: add the models you use.
 */
export const DEFAULT_PRICES: PriceTable = {
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

/**
 * Find a price for a model. Exact match first, then the longest table key that is a prefix
 * of the model name (so "claude-opus-5-5-preview" or "my-model@2026" still resolve).
 * Matching is case-insensitive and ignores a leading "provider/" segment.
 */
export function findPrice(model: string, table: PriceTable): ModelPrice | undefined {
  const norm = (s: string) => s.toLowerCase();
  const candidates = [model, model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model].map(norm);
  const entries = Object.entries(table).map(([k, v]) => [norm(k), v] as const);
  for (const c of candidates) {
    const exact = entries.find(([k]) => k === c);
    if (exact) return exact[1];
  }
  let best: { len: number; price: ModelPrice } | undefined;
  for (const c of candidates) {
    for (const [k, v] of entries) {
      if (c.startsWith(k) && (!best || k.length > best.len)) best = { len: k.length, price: v };
    }
  }
  return best?.price;
}

export function callCost(e: ModelCallEvent, table: PriceTable): number | undefined {
  if (e.cost !== undefined) return e.cost;
  const p = findPrice(e.model, table);
  if (!p) return undefined;
  const cacheRead = e.cache_read_tokens ?? 0;
  const cacheWrite = e.cache_write_tokens ?? 0;
  return (
    (e.input_tokens * p.input +
      e.output_tokens * p.output +
      cacheRead * (p.cache_read ?? p.input) +
      cacheWrite * (p.cache_write ?? p.input)) /
    1_000_000
  );
}

export interface CostSummary {
  usd: number;
  /** Models with no reported cost and no price-table entry. */
  unpriced: string[];
}

export function trajectoryCost(t: Trajectory, table: PriceTable): CostSummary {
  let usd = 0;
  const unpriced = new Set<string>();
  for (const e of modelCalls(t)) {
    const c = callCost(e, table);
    if (c === undefined) unpriced.add(e.model);
    else usd += c;
  }
  return { usd, unpriced: [...unpriced] };
}

export function mergePrices(overrides?: PriceTable, base: PriceTable = DEFAULT_PRICES): PriceTable {
  return { ...base, ...(overrides ?? {}) };
}
