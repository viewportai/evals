import { SCHEMAS, type SchemaKind } from "./types.js";

/** A parsed `$schema` id: `https://getviewport.com/schemas/<path>/v<N>.json` (FOUNDATIONS 2.4). */
export interface SchemaId {
  path: string;
  major: number;
}

const SCHEMA_RE = /^https:\/\/getviewport\.com\/schemas\/([a-z0-9_/-]+)\/v(\d+)\.json$/;

export function parseSchemaId(id: string): SchemaId | undefined {
  const m = SCHEMA_RE.exec(id);
  if (!m?.[1] || !m[2]) return undefined;
  return { path: m[1], major: Number(m[2]) };
}

export type VersionCheck =
  | { ok: true; major: number }
  | { ok: false; reason: "newer"; found: number; supported: number }
  | { ok: false; reason: "mismatch"; found: string; expected: string };

/**
 * Whether the viewer can read a document of `kind`. A missing `$schema` is accepted (optional on input), as are
 * older or equal majors (additive within a major). A newer major is refused so the UI can say "update".
 */
export function checkSchema(doc: unknown, kind: SchemaKind): VersionCheck {
  const expected = SCHEMAS[kind];
  const raw = typeof doc === "object" && doc !== null ? (doc as { $schema?: unknown }).$schema : undefined;
  if (raw === undefined) return { ok: true, major: expected.major };
  const id = typeof raw === "string" ? parseSchemaId(raw) : undefined;
  if (!id || id.path !== expected.path)
    return { ok: false, reason: "mismatch", found: String(raw), expected: `${expected.path}/v${expected.major}` };
  if (id.major > expected.major) return { ok: false, reason: "newer", found: id.major, supported: expected.major };
  return { ok: true, major: id.major };
}
