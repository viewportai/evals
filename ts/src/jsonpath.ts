/**
 * A small JSONPath subset, enough for asserting on agent args and outputs:
 *   $            root
 *   .key  ['key'] ["key"]   child
 *   [0]  [-1]    array index (negative counts from the end)
 *   [*]  .*      wildcard over array items or object values
 *   ..key        recursive descent
 * Returns every value the path resolves to.
 */

type Segment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" }
  | { kind: "descend"; key: string | null };

export function parsePath(path: string): Segment[] {
  let i = 0;
  const segs: Segment[] = [];
  if (path.startsWith("$")) i = 1;
  const readIdent = (): string => {
    const m = /^[A-Za-z0-9_$-]+/.exec(path.slice(i));
    if (!m) throw new Error(`Invalid JSONPath "${path}" at position ${i}`);
    i += m[0].length;
    return m[0];
  };
  while (i < path.length) {
    const ch = path[i];
    if (path.startsWith("..", i)) {
      i += 2;
      if (path[i] === "*") {
        i++;
        segs.push({ kind: "descend", key: null });
      } else {
        segs.push({ kind: "descend", key: readIdent() });
      }
    } else if (ch === ".") {
      i++;
      if (path[i] === "*") {
        i++;
        segs.push({ kind: "wildcard" });
      } else {
        segs.push({ kind: "key", key: readIdent() });
      }
    } else if (ch === "[") {
      const end = path.indexOf("]", i);
      if (end < 0) throw new Error(`Invalid JSONPath "${path}": missing ]`);
      const inner = path.slice(i + 1, end).trim();
      i = end + 1;
      if (inner === "*") segs.push({ kind: "wildcard" });
      else if (/^-?\d+$/.test(inner)) segs.push({ kind: "index", index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) segs.push({ kind: "key", key: inner.slice(1, -1) });
      else throw new Error(`Invalid JSONPath "${path}": unsupported selector [${inner}]`);
    } else if (segs.length === 0 && i === 0) {
      // Allow paths without a leading "$", e.g. "items[0].id".
      segs.push({ kind: "key", key: readIdent() });
    } else {
      throw new Error(`Invalid JSONPath "${path}" at position ${i}`);
    }
  }
  return segs;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function children(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v)) return Object.values(v);
  return [];
}

function descendants(v: unknown): unknown[] {
  const out: unknown[] = [v];
  for (const c of children(v)) out.push(...descendants(c));
  return out;
}

export function queryPath(root: unknown, path: string): unknown[] {
  let current: unknown[] = [root];
  for (const seg of parsePath(path)) {
    const next: unknown[] = [];
    for (const v of current) {
      switch (seg.kind) {
        case "key":
          if (isObj(v) && Object.hasOwn(v, seg.key)) next.push(v[seg.key]);
          break;
        case "index":
          if (Array.isArray(v)) {
            const idx = seg.index < 0 ? v.length + seg.index : seg.index;
            if (idx >= 0 && idx < v.length) next.push(v[idx]);
          }
          break;
        case "wildcard":
          next.push(...children(v));
          break;
        case "descend":
          for (const d of descendants(v)) {
            if (seg.key === null) next.push(...children(d));
            else if (isObj(d) && Object.hasOwn(d, seg.key)) next.push(d[seg.key]);
          }
          break;
      }
    }
    current = next;
  }
  return current;
}
