/**
 * TEMPORARY shim: these helpers are requested as public exports of @viewportai/core (isPlainObject, joinPath,
 * didYouMean, rangeIssues, sha256Hex). Delete this file and import from core once they are exported; core's
 * versions are the shared behavior every Viewport package must use.
 */
import { createHash } from "node:crypto";
import { jsonType, type SpecIssue } from "@viewportai/core";

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export function joinPath(prefix: string, rel: string): string {
  if (prefix === "") return rel;
  if (rel === "") return prefix;
  return rel.startsWith("[") ? `${prefix}${rel}` : `${prefix}.${rel}`;
}

function distance(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  let prev2: number[] = [];
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      let v = Math.min(
        (prev[j] as number) + 1,
        (cur[j - 1] as number) + 1,
        (prev[j - 1] as number) + (x[i - 1] === y[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1])
        v = Math.min(v, (prev2[j - 2] as number) + 1);
      cur.push(v);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[y.length] as number;
}

export function didYouMean(key: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  const limit = Math.min(2, Math.ceil(Array.from(key).length / 2) - 1);
  for (const c of [...candidates].sort()) {
    const d = distance(key, c);
    if (d <= limit && d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}

export function rangeIssues(value: unknown, path: (seg?: string) => string): SpecIssue[] {
  const bound = (v: unknown, at: string): SpecIssue[] =>
    typeof v !== "number" || !Number.isInteger(v)
      ? [{ path: at, code: "type", message: `expected integer, got ${jsonType(v)}` }]
      : v < 0
        ? [{ path: at, code: "minimum", message: "expected >= 0" }]
        : [];
  if (typeof value === "number") return bound(value, path());
  if (!isPlainObject(value))
    return [{ path: path(), code: "type", message: `expected integer or object, got ${jsonType(value)}` }];
  const out: SpecIssue[] = [];
  const keys = Object.keys(value);
  if (keys.length === 0) out.push({ path: path(), code: "min_properties", message: "expected at least 1 key" });
  for (const k of keys) {
    if (k === "min" || k === "max") out.push(...bound(value[k], path(k)));
    else {
      const s = didYouMean(k, ["min", "max"]);
      out.push(
        s
          ? { path: path(k), code: "unknown_key", message: "unknown key", suggestion: s }
          : { path: path(k), code: "unknown_key", message: "unknown key" },
      );
    }
  }
  const { min, max } = value as { min?: unknown; max?: unknown };
  if (out.length === 0 && typeof min === "number" && typeof max === "number" && min > max) {
    out.push({ path: path(), code: "range_order", message: "min must be <= max" });
  }
  return out;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
