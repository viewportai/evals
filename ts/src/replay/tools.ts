/**
 * Tool stubs for `replay: { tools: recorded }`: tool calls are served from a recorded trajectory (an imported
 * production trace) instead of running, matched by tool name plus canonical arguments, in recorded order.
 *
 * ```ts
 * import { stubTools } from "@viewportai/evals";
 *
 * const tools = stubTools([lookupOrder, issueRefund]);   // served from the trace inside a case run
 * ```
 *
 * Serving happens in a core ToolMiddleware, inside the tool's recording span: the call is still recorded (with the
 * served result), and HITL gates wrapped around the tool still run. World tools are stubbed automatically; other
 * tools are served once wrapped with `stubTools`. Until core has a scope-level tool server (requested in
 * `_work/core-requests.md`), a tool that is not wrapped runs for real. Python's `_replay/tools.py` is the twin.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  canonicalJson,
  type ErrorInfo,
  type Tool,
  type ToolCallEvent,
  type Trajectory,
  toolMiddleware,
  wrapTool,
} from "@viewportai/core";
import { ViewportEvalsError } from "../errors.js";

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

/** An error rebuilt from a recorded `ErrorInfo`: its `name` is the recorded type, so the call records the same. */
function recordedError(e: ErrorInfo): Error {
  const err = new Error(e.message);
  err.name = e.type;
  return err;
}

/**
 * Serves tool results from a recorded trajectory. Each recorded `tool_call` serves once; identical calls serve in
 * recorded order. `worldTool` resolves a tool by name for `on_miss: world` (the runner passes the run's worlds).
 */
export class ToolServer {
  readonly onMiss: OnMiss;
  readonly misses: ToolMiss[] = [];
  /** Resolves a tool by name for `on_miss: world`; the runner points it at the run's world instances. */
  worldTool: (name: string) => Tool | undefined;
  readonly #calls: Recorded[];

  constructor(
    recording: Pick<Trajectory, "events">,
    options: { onMiss?: OnMiss; worldTool?: (name: string) => Tool | undefined } = {},
  ) {
    this.onMiss = options.onMiss ?? "error";
    this.worldTool = options.worldTool ?? (() => undefined);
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
  take(name: string, args: unknown): { result?: unknown; error?: ErrorInfo } | undefined {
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

  /** Serve one call: a recorded outcome, else the miss policy. `next` runs the tool itself. */
  async serve(tool: Tool, args: unknown, next: () => Promise<unknown>): Promise<unknown> {
    const hit = this.take(tool.name, args);
    if (hit) {
      if (hit.error) throw recordedError(hit.error);
      return hit.result;
    }
    this.misses.push({ tool_name: tool.name, args, handled: this.onMiss });
    if (this.onMiss === "live") return next();
    if (this.onMiss === "world") {
      const w = this.worldTool(tool.name);
      if (w === tool) return next();
      if (w) return scope.exit(() => w.execute(args as never));
    }
    throw missError(tool.name, args, this.onMiss);
  }
}

function missError(name: string, args: unknown, onMiss: OnMiss): ViewportEvalsError {
  const why = onMiss === "world" ? "; no world has a tool by that name" : "";
  return new ViewportEvalsError(
    "evals.replay_tool_miss",
    `${name}(${canonicalJson(args ?? {})}) is not in the recording${why}. Set replay.on_miss to world or live to run it`,
  );
}

const scope = new AsyncLocalStorage<ToolServer>();

/** Run `fn` with `server` serving every stubbed tool called inside it. */
export const withToolServer = <T>(server: ToolServer, fn: () => T): T => scope.run(server, fn);

/** The server in scope, if any. */
export const currentToolServer = (): ToolServer | undefined => scope.getStore();

/** The middleware: serves from the scope's server, runs the tool when there is none. */
export const replayToolsMiddleware = toolMiddleware(async (call, next) => {
  const server = scope.getStore();
  return server ? server.serve(call.tool, call.args, () => next()) : next();
});

const STUBBED = Symbol.for("viewportai.evals.stubbed");

/** A tool served from the recording inside a `replay: { tools: recorded }` run; outside one it runs as usual. */
export function stubTool<A, R>(tool: Tool<A, R>): Tool<A, R> {
  if ((tool as { [STUBBED]?: boolean })[STUBBED]) return tool;
  const out = wrapTool(tool, replayToolsMiddleware);
  Object.defineProperty(out, STUBBED, { value: true, enumerable: true });
  return out;
}

/** `stubTool` for each tool. */
export const stubTools = <T extends readonly Tool[]>(tools: T): { [K in keyof T]: T[K] } =>
  tools.map((t) => stubTool(t)) as unknown as { [K in keyof T]: T[K] };
