/**
 * Recorded tool results for `replay: { tools: recorded }`: tool calls are served from a recorded trajectory (an
 * imported production trace) instead of running, matched by tool name plus canonical arguments, in recorded order.
 *
 * ```ts
 * import { withToolServer } from "@viewportai/core";
 * import { RecordedTools } from "@viewportai/evals";
 *
 * const recorded = new RecordedTools(importedTrajectory);
 * await withToolServer(recorded.serve, () => agent.run(prompt));   // what the runner does for the case
 * ```
 *
 * `serve` is a core tool server: core asks it where the tool body would run, after argument validation and inside
 * every middleware and the recording span. So any core-recorded tool (`defineTool`, `wrapTool`, world tools,
 * adapter-wrapped tools) is served, HITL gates still decide first, and a served call records as an ordinary
 * `tool_call` with the span attribute `viewport.tool.served`. Python's `_replay/tools.py` is the twin.
 */
import { canonicalJson, type ErrorInfo, type ToolCallEvent, type ToolServed, type Trajectory } from "@viewportai/core";

/** What a call the recording never made does: fail it (default), run the world's tool, or run the real tool. */
export type OnMiss = "error" | "world" | "live";

/** A tool call that was not in the recording. */
export interface ToolMiss {
  tool_name: string;
  args: unknown;
  /** What happened: `error` (failed with `evals.replay_tool_miss`), `world` or `live` (ran). */
  handled: OnMiss;
}

interface Recorded {
  key: string;
  name: string;
  args: unknown;
  /** The recorded args hold a secret marker, so they also match by wildcard (see `matchesMasked`). */
  masked: boolean;
  result?: unknown;
  error?: ErrorInfo;
  used: boolean;
}

const keyOf = (name: string, args: unknown): string => `${name}\u0000${canonicalJson(args ?? {})}`;

/** Core's marker for a `writeOnly` argument in a recorded tool call: `[redacted hmac:<12 hex>]`. */
const SECRET_MARKER = /^\[redacted hmac:[0-9a-f]{12}\]$/;

const holdsMarker = (v: unknown): boolean =>
  typeof v === "string"
    ? SECRET_MARKER.test(v)
    : Array.isArray(v)
      ? v.some(holdsMarker)
      : v !== null && typeof v === "object" && Object.values(v).some(holdsMarker);

/**
 * Whether live arguments match recorded ones in which secrets were masked. A marker matches any present live value
 * at its position: the HMAC key is random per process unless VIEWPORT_REDACT_KEY is set, and derived per tenant,
 * so a live value cannot be masked the same way reliably. Everything else must be equal.
 */
export function matchesMasked(recorded: unknown, live: unknown): boolean {
  if (typeof recorded === "string" && SECRET_MARKER.test(recorded)) return live !== undefined && live !== null;
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(live) && live.length === recorded.length && recorded.every((r, i) => matchesMasked(r, live[i]))
    );
  }
  if (recorded !== null && typeof recorded === "object") {
    if (live === null || typeof live !== "object" || Array.isArray(live)) return false;
    const rk = Object.keys(recorded).filter((k) => (recorded as Record<string, unknown>)[k] !== undefined);
    const lk = Object.keys(live).filter((k) => (live as Record<string, unknown>)[k] !== undefined);
    if (rk.length !== lk.length) return false;
    return rk.every(
      (k) =>
        Object.hasOwn(live, k) &&
        matchesMasked((recorded as Record<string, unknown>)[k], (live as Record<string, unknown>)[k]),
    );
  }
  return canonicalJson(recorded ?? null) === canonicalJson(live ?? null);
}

/**
 * Serves tool results from a recorded trajectory. Each recorded `tool_call` serves once; identical calls serve in
 * recorded order. A call the recording never made follows `onMiss`: `error` answers `evals.replay_tool_miss`, `live`
 * runs the tool, and `world` runs it when a declared world has a tool of that name (`worldHas`; the runner points it
 * at the run's worlds), else answers the miss.
 */
export class RecordedTools {
  readonly onMiss: OnMiss;
  readonly misses: ToolMiss[] = [];
  /** Whether a declared world has a tool by this name, for `on_miss: world`. */
  worldHas: (name: string) => boolean;
  readonly #calls: Recorded[];

  constructor(
    recording: Pick<Trajectory, "events">,
    options: { onMiss?: OnMiss; worldHas?: (name: string) => boolean } = {},
  ) {
    this.onMiss = options.onMiss ?? "error";
    this.worldHas = options.worldHas ?? (() => false);
    this.#calls = recording.events
      .filter((e): e is ToolCallEvent => e.type === "tool_call")
      .map((e) => ({
        key: keyOf(e.tool_name, e.args),
        name: e.tool_name,
        args: e.args ?? {},
        masked: holdsMarker(e.args),
        ...(e.error ? { error: e.error } : { result: e.result }),
        used: false,
      }));
  }

  /** The next unused recorded call with this name and arguments, or undefined. */
  take(name: string, args: unknown): ToolServed | undefined {
    const key = keyOf(name, args);
    const hit = this.#calls.find(
      (c) => !c.used && (c.key === key || (c.masked && c.name === name && matchesMasked(c.args, args ?? {}))),
    );
    if (!hit) return undefined;
    hit.used = true;
    return hit.error ? { error: hit.error } : { result: hit.result };
  }

  /** Recorded calls the run never made. */
  get unused(): number {
    return this.#calls.filter((c) => !c.used).length;
  }

  /** The core tool server: a recorded outcome, else the miss policy (`undefined` runs the tool). */
  readonly serve = ({ tool_name, args }: { tool_name: string; args: unknown }): ToolServed | undefined => {
    const hit = this.take(tool_name, args);
    if (hit) return hit;
    this.misses.push({ tool_name, args, handled: this.onMiss });
    if (this.onMiss === "live" || (this.onMiss === "world" && this.worldHas(tool_name))) return undefined;
    const why = this.onMiss === "world" ? "; no world has a tool by that name" : "";
    return {
      error: {
        type: "evals.replay_tool_miss",
        message: `${tool_name}(${canonicalJson(args ?? {})}) is not in the recording${why}. Set replay.on_miss to world or live to run it`,
      },
    };
  };
}
