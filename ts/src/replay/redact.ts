/**
 * Redaction for anything that leaves the process: fixture trajectories, exporter payloads. Exchanges are masked as
 * they are recorded (session.ts); this covers the rest with the same patterns. The Python twin is `_replay/redact.py`.
 */
import type { Trajectory } from "@viewportai/core";
import { blockedMessage, hostPort } from "./errors.js";
import { stableJson } from "./key.js";
import { maskDeep, maskSecrets } from "./normalize.js";
import type { ReplayBlocked } from "./types.js";

export { maskSecrets };

/** A masked deep copy of any JSON-like payload. The input is not mutated. */
export const redactPayload = <T>(value: T): T => maskDeep(value);

/**
 * A trajectory as it may be stored: every string masked, then the user's `redactTrajectory` hook. Returns the
 * input itself when neither changed anything, so `stored === trajectory` means masking was a no-op.
 */
export function maskTrajectory(trajectory: Trajectory, hook?: (t: Trajectory) => Trajectory): Trajectory {
  const masked = maskDeep(trajectory);
  const out = hook ? hook(masked) : masked;
  return stableJson(out) === stableJson(trajectory) ? trajectory : out;
}

/**
 * A streamed attempt header as it may leave the process: the header as a trajectory with no events, masked like
 * `maskTrajectory`. Only the header fields come back, so a hook cannot add fields to it. A hook that throws on the
 * partial trajectory streams the header without its input (the final trajectory is masked whole).
 */
export function maskHeader<H extends { $schema: string; id: string; started_at: string; input?: unknown }>(
  header: H,
  hook?: (t: Trajectory) => Trajectory,
): H {
  let t: Record<string, unknown>;
  try {
    t = maskTrajectory({ ...header, events: [] } as unknown as Trajectory, hook) as unknown as Record<string, unknown>;
  } catch {
    return { $schema: header.$schema, id: header.id, started_at: header.started_at } as H;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(header)) if (k in t) out[k] = t[k];
  return out as H;
}

/**
 * A streamed event as it may leave the process: a one-event trajectory under `header`, masked like `maskTrajectory`.
 * Returns undefined, so the event is not streamed, when the hook throws, drops the event or adds others: the final
 * trajectory, masked whole, still shows it.
 */
export function maskEvent<E>(
  event: E,
  header: { $schema: string; id: string; started_at: string } | undefined,
  hook?: (t: Trajectory) => Trajectory,
): E | undefined {
  const masked = maskDeep(event);
  if (!hook) return masked;
  try {
    const out = hook({ ...(header ?? {}), events: [masked] } as unknown as Trajectory);
    return out?.events?.length === 1 ? (out.events[0] as E) : undefined;
  } catch {
    return undefined;
  }
}

/** Dotted paths (up to five, then a count) where `stored` differs from `raw`. */
export function maskedPaths(raw: unknown, stored: unknown): string[] {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (typeof a === "string" || typeof b === "string") {
      if (a !== b) out.push(path || "(root)");
      return;
    }
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of keys) {
        const key = Array.isArray(a) ? `[${k}]` : path ? `.${k}` : k;
        walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}${key}`);
      }
      return;
    }
    if (stableJson(a) !== stableJson(b)) out.push(path || "(root)");
  };
  walk(raw, stored, "");
  return out.length > 5 ? [...out.slice(0, 5), `and ${out.length - 5} more`] : out;
}

/** The warning when a failing record run was judged on values masking changed. The Python twin says the same. */
export const maskedWarning = (caseId: string, paths: readonly string[]): string =>
  `case ${caseId}: masking changed ${paths.join(", ")} in the stored trajectory, and the run failed. Assertions read ` +
  "the stored values, as replay will; if one checks a secret-shaped value, assert on something else or use a " +
  "placeholder (a key containing EXAMPLE or xxxx stays readable).";

/** Emit `maskedWarning` once per case and paths. */
const warned = new Set<string>();
export function warnMasked(caseId: string, paths: readonly string[]): void {
  const message = maskedWarning(caseId, paths);
  if (warned.has(message)) return;
  warned.add(message);
  process.emitWarning(message, { code: "VIEWPORT_EVALS_MASKED" });
}

/** `host:port (transport)` for the first three distinct blocked targets, then a count of the rest. */
export function blockedTargets(blocked: readonly ReplayBlocked[]): string {
  const seen = [...new Set(blocked.map((b) => `${hostPort(b.host, b.port)} (${b.transport})`))];
  const head = seen.slice(0, 3).join(", ");
  return seen.length > 3 ? `${head}, and ${seen.length - 3} more` : head;
}

export { blockedMessage };
