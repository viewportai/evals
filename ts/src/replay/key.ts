/**
 * TEMPORARY: replace with core's stableJson once @viewportai/core is importable.
 *
 * Stable JSON and the replay match key. The Python twin (`viewportai/evals/_replay/key.py`) must produce
 * byte-identical output for the same value; shared vectors in both test suites pin that.
 *
 * Stable JSON: object keys sorted by Unicode code point, no whitespace, strings escaped as `JSON.stringify` does
 * (lone surrogates as `\udxxx`), numbers printed per ECMAScript `Number::toString` (non-finite prints `null`).
 */

import { createHash } from "node:crypto";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Compare strings by Unicode code point (UTF-8 byte order), not by UTF-16 code unit. */
export function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return remap(x) - remap(y);
  }
  return a.length - b.length;
}
// Surrogates (D800-DFFF) encode code points above FFFF, so they sort after E000-FFFF.
const remap = (u: number): number => (u >= 0xd800 ? (u < 0xe000 ? u + 0x2000 : u - 0x800) : u);

/** Compact, deterministic JSON. `undefined` object members are skipped; `undefined` array items print `null`. */
export function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "number":
      return Number.isFinite(value) ? String(value) : "null";
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "object": {
      if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort(compareCodePoints)) {
        if (obj[k] !== undefined) parts.push(`${JSON.stringify(k)}:${stableJson(obj[k])}`);
      }
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError(`stableJson: cannot serialize a ${typeof value}`);
  }
}

/** The fields that identify a model request. `body` is already normalized (see `normalize.ts`). */
export interface KeyParts {
  method: string;
  host: string;
  path: string;
  body: JsonValue;
}

/** `sha256:<hex>` of the stable JSON of `{ body, host, method, path }`. */
export function matchKey(parts: KeyParts): string {
  const canonical = stableJson({ method: parts.method, host: parts.host, path: parts.path, body: parts.body });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}
