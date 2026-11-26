/**
 * Trajectory segments: core trajectory store records (`*.records.jsonl`, `trajectory-record/v1`) and trajectory JSONL
 * files (a header line without `events`, then one event per line, as `attempt-<n>.trajectory.jsonl` and durable
 * sinks write them). Both are stitched with core's `stitch`, so episodes group by `episode_id`, a re-run event is
 * kept once by id, and an unfinished span reads as interrupted, exactly as `readTrajectory` reads a store.
 */
import { type Event, isoTimestamp, type Trajectory } from "@viewportai/core";
import { stitch, type TrajectoryRecord } from "@viewportai/core/store";
import { arr, type ImportedTrace, obj, parseTimestamp, str } from "./common.js";

const KINDS = new Set(["segment", "start", "event", "end"]);

/** A `trajectory-record/v1` line. */
export const isRecord = (v: unknown): v is TrajectoryRecord => {
  const o = obj(v);
  return (
    typeof o.kind === "string" &&
    KINDS.has(o.kind) &&
    typeof o.trajectory_id === "string" &&
    typeof o.segment_id === "string"
  );
};

/** A trajectory JSONL file as records of one segment named `segmentId`. */
export function segmentRecords(
  header: Record<string, unknown>,
  events: readonly Event[],
  segmentId: string,
): TrajectoryRecord[] {
  const trajectoryId = str(header.id) ?? "imported";
  const startedAt = str(header.started_at) ?? str(events[0]?.started_at) ?? "1970-01-01T00:00:00.000Z";
  const attrs = obj(header.attributes);
  const episode = str(header.episode_id) ?? str(attrs.episode_id);
  const out: TrajectoryRecord[] = [
    {
      kind: "segment",
      trajectory_id: trajectoryId,
      segment_id: segmentId,
      seq: 0,
      started_at: startedAt,
      ...(episode !== undefined ? { episode_id: episode } : {}),
      ...(str(header.tenant) !== undefined ? { tenant: str(header.tenant) as string } : {}),
      ...(header.input !== undefined ? { input: header.input } : {}),
    },
  ];
  events.forEach((event, i) => {
    out.push({ kind: "event", trajectory_id: trajectoryId, segment_id: segmentId, seq: i + 1, event });
  });
  const latency = typeof header.latency_ms === "number" ? header.latency_ms : undefined;
  const start = parseTimestamp(startedAt);
  if (header.output !== undefined || header.error !== undefined || latency !== undefined) {
    const endedAt = start !== undefined && latency !== undefined ? isoTimestamp(start + latency) : startedAt;
    out.push({
      kind: "end",
      trajectory_id: trajectoryId,
      segment_id: segmentId,
      seq: events.length + 1,
      ended_at: endedAt,
      ...(header.output !== undefined ? { output: header.output } : {}),
      ...(header.error !== undefined ? { error: header.error as never } : {}),
    });
  }
  return out;
}

/** Stitch records into one trace per trajectory (tenant plus id), in first-seen order. */
export function tracesFromRecords(
  records: readonly TrajectoryRecord[],
  format: "records" | "segments",
): ImportedTrace[] {
  const groups = new Map<string, TrajectoryRecord[]>();
  const tenants = new Map<string, string | undefined>();
  for (const r of records) if (r.kind === "segment") tenants.set(`${r.trajectory_id}`, r.tenant);
  for (const r of records) {
    const key = `${tenants.get(r.trajectory_id) ?? ""}\u0000${r.trajectory_id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].map((group) => {
    const trajectory = stitch(group) as Trajectory;
    return { id: trajectory.id ?? (group[0] as TrajectoryRecord).trajectory_id, format, trajectory };
  });
}

/** Events and header of a trajectory JSONL file; undefined when the lines are not that shape. */
export function splitSegment(
  lines: readonly unknown[],
): { header: Record<string, unknown>; events: Event[] } | undefined {
  const [head, ...rest] = lines;
  const h = obj(head);
  if (head === undefined || "events" in h || isRecord(head)) return undefined;
  if (!rest.every((e) => typeof obj(e).type === "string")) return undefined;
  if (rest.length === 0 && typeof h.type === "string") return undefined;
  return { header: h, events: arr(rest) as Event[] };
}
