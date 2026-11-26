/**
 * Truncated events (console/DESIGN.md 5.3, approved additive amendment). An event that would pass 48 KiB arrives with:
 *
 *   truncated: true
 *   truncated_digests: { "<dotted path>": "sha256:<hex>", ... }     e.g. "args", "result", "content", "error.message"
 *
 * Any event type may be truncated. A string keeps a code-point prefix (`args`, `result` and `content` keep the
 * largest prefix that fits; other strings are cut to 1024 code points). A cut object or array becomes `{}` or `[]`,
 * and a cut non-string `result` becomes `null`. The viewer labels every listed path and never shows the kept value
 * as the complete one.
 */
import type { TrajectoryEvent } from "../contract/types.js";

export interface Truncation {
  /** Dotted path from the event: `args`, `result`, `content`, `error.message`, `input_messages`. */
  path: string;
  /** `sha256:<hex>` of the full value. */
  digest: string;
  /** What arrived at the path. A string is a kept prefix; anything else is a placeholder. */
  kept: unknown;
  /** Nothing of the value arrived (`""`, `{}`, `[]`, `null`, missing): show "not shown, too large". */
  empty: boolean;
}

/** The value at a dotted path, or undefined. Array indexes are plain segments (`input_messages.0.content`). */
export function atPath(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const seg of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** The truncated paths of an event, in the writer's order; empty when the event is complete. */
export function truncationsOf(e: TrajectoryEvent): Truncation[] {
  if (e.truncated !== true) return [];
  const digests = e.truncated_digests;
  if (typeof digests !== "object" || digests === null || Array.isArray(digests)) return [];
  const out: Truncation[] = [];
  for (const [path, digest] of Object.entries(digests as Record<string, unknown>)) {
    if (typeof digest !== "string" || path === "") continue;
    const kept = atPath(e, path);
    out.push({ path, digest, kept, empty: typeof kept !== "string" || kept === "" });
  }
  return out;
}

/** Whether the event says it was truncated, even if it names no path (show an event-level note then). */
export const isTruncated = (e: TrajectoryEvent): boolean => e.truncated === true;
