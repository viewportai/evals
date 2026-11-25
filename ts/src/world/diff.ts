/**
 * Plain JSON state: the check, copies, seed merging, the snapshot diff and its inverse (replaying recorded changes
 * onto an initial state). Python's `_world/_diff.py` is the same algorithm, pinned by spec/conformance/worlds.
 */
import { compareCodePoints, deepEqual, MAX_SAFE_INTEGER } from "@viewportai/core";
import { formatWorldPath, type Segment, segmentsOf } from "./paths.js";

/** One change to a world's state. `before` is set for remove and replace, `after` for add and replace. */
export interface WorldChange {
  op: "add" | "remove" | "replace";
  /** Where, as a world path: `$.refunds['R-1001']`. */
  path: string;
  before?: unknown;
  after?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function describe(v: unknown): string {
  if (v === undefined) return "undefined";
  if (typeof v === "number") return Number.isFinite(v) ? "an integer beyond 2^53" : String(v);
  if (typeof v === "object" && v !== null) return `a ${(v as object).constructor?.name ?? "non-plain object"}`;
  return `a ${typeof v}`;
}

/** Where a value stops being plain JSON, and what is there; `undefined` when it is all JSON. */
export function jsonIssue(value: unknown, at: Segment[] = []): { path: string; found: string } | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    const ok = Number.isFinite(value) && !(Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER);
    return ok ? undefined : { path: formatWorldPath(at), found: describe(value) };
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = jsonIssue(value[i], [...at, i]);
      if (bad) return bad;
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const k of Object.keys(value).sort(compareCodePoints)) {
      const bad = jsonIssue(value[k], [...at, k]);
      if (bad) return bad;
    }
    return undefined;
  }
  return { path: formatWorldPath(at), found: describe(value) };
}

/** A deep copy of checked JSON. Keys are defined as own data, so `__proto__` stays an ordinary key. */
export function copyJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyJson) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyJson(v)])) as T;
  return value;
}

/** Objects merge key by key, recursively; anything else in the seed (arrays, scalars, null) replaces. */
export function mergeSeed(base: unknown, seed: unknown): unknown {
  if (!isRecord(base) || !isRecord(seed)) return copyJson(seed);
  const out = copyJson(base) as Record<string, unknown>;
  for (const [k, v] of Object.entries(seed)) {
    Object.defineProperty(out, k, {
      value: Object.hasOwn(out, k) ? mergeSeed(out[k], v) : copyJson(v),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function walk(before: unknown, after: unknown, at: Segment[], out: WorldChange[]): void {
  if (deepEqual(before, after)) return;
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(compareCodePoints);
    for (const k of keys) {
      const path = [...at, k];
      if (!Object.hasOwn(after, k))
        out.push({ op: "remove", path: formatWorldPath(path), before: copyJson(before[k]) });
      else if (!Object.hasOwn(before, k))
        out.push({ op: "add", path: formatWorldPath(path), after: copyJson(after[k]) });
      else walk(before[k], after[k], path, out);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    // By index, never as moves: removing the first of three items replaces [0] and [1] and removes [2].
    for (let i = 0; i < Math.max(before.length, after.length); i++) {
      const path = [...at, i];
      if (i >= after.length) out.push({ op: "remove", path: formatWorldPath(path), before: copyJson(before[i]) });
      else if (i >= before.length) out.push({ op: "add", path: formatWorldPath(path), after: copyJson(after[i]) });
      else walk(before[i], after[i], path, out);
    }
    return;
  }
  out.push({ op: "replace", path: formatWorldPath(at), before: copyJson(before), after: copyJson(after) });
}

/** The changes that turn `before` into `after`, in structural order (keys by code point, indexes ascending). */
export function diffState(before: unknown, after: unknown): WorldChange[] {
  const out: WorldChange[] = [];
  walk(before, after, [], out);
  return out;
}

/**
 * Replay one diff's changes onto a copy of `state`. Array removals run last, highest index first (a diff only
 * removes from the end of an array, so this is exact). A change does not fit when its parent is missing or of the
 * wrong kind, an add finds the key taken, or a remove or replace finds something other than its recorded `before`.
 * Returns the path of the first change that does not fit, if any.
 */
export function applyChanges(
  state: unknown,
  changes: readonly WorldChange[],
): { ok: true; state: unknown } | { ok: false; path: string } {
  const root: { value: unknown } = { value: copyJson(state) };
  const removals: Array<{ list: unknown[]; index: number }> = [];
  for (const c of changes) {
    let segments: Segment[];
    try {
      segments = segmentsOf(c.path);
    } catch {
      return { ok: false, path: typeof c.path === "string" ? c.path : "(missing)" };
    }
    let parent: unknown = root;
    let key: Segment = "value";
    for (const s of segments) {
      parent = typeof key === "number" ? (parent as unknown[])[key] : (parent as Record<string, unknown>)[key];
      key = s;
      if (typeof s === "number" ? !Array.isArray(parent) : !isRecord(parent)) return { ok: false, path: c.path };
    }
    const value = copyJson(c.after);
    // A recorded `before` must still be there: otherwise the seed or the world changed since the recording.
    const drifted = (current: unknown) => c.op !== "add" && "before" in c && !deepEqual(current, c.before);
    if (Array.isArray(parent)) {
      const i = key as number;
      if (c.op === "add" && i === parent.length) parent.push(value);
      else if (i >= parent.length || drifted(parent[i])) return { ok: false, path: c.path };
      else if (c.op === "remove") removals.push({ list: parent, index: i });
      else if (c.op === "replace") parent[i] = value;
      else return { ok: false, path: c.path };
    } else {
      const o = parent as Record<string, unknown>;
      const k = key as string;
      const has = parent === root || Object.hasOwn(o, k);
      if ((c.op === "add" ? has : !has) || drifted(o[k])) return { ok: false, path: c.path };
      if (c.op === "remove") delete o[k];
      else Object.defineProperty(o, k, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  removals.sort((a, b) => b.index - a.index);
  for (const r of removals) r.list.splice(r.index, 1);
  return { ok: true, state: root.value };
}
