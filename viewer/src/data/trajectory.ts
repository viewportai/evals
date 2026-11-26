/**
 * Reading `attempt-<n>.trajectory.jsonl` (FOUNDATIONS 2.3): the first line is the header without `events`, then one
 * event per line. While a run is live the file grows, so the reader keeps the byte offset of the last complete line
 * and asks for the rest with an HTTP Range (console/DESIGN.md 7.2). A partial last line is left for the next read.
 * Events are deduplicated by `id`, because writers are at-least-once (evals/DESIGN.md 20.12).
 */

import type { Trajectory, TrajectoryEvent } from "../contract/types.js";
import { checkSchema } from "../contract/version.js";
import type { FetchLike } from "./client.js";

const NL = 0x0a;

/** Placeholder event type for a line that is not a JSON event, so later positions stay aligned. */
export const UNREADABLE_LINE = "viewport.viewer.unreadable_line";

export type TrajectoryHeader = Omit<Trajectory, "events">;

export class TrajectoryUnsupportedError extends Error {
  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(`trajectory/v${found} is newer than this viewer (v${supported})`);
    this.name = "TrajectoryUnsupportedError";
  }
}

export class TrajectoryMissingError extends Error {
  constructor(readonly url: string) {
    super(`not found: ${url}`);
    this.name = "TrajectoryMissingError";
  }
}

/** Incremental JSONL parser over bytes. Pure apart from its own state; the HTTP part lives in TrajectoryReader. */
export class JsonlTrajectory {
  header: TrajectoryHeader | undefined;
  events: TrajectoryEvent[] = [];
  /** Lines that were not a JSON event. Each keeps its position as an `UNREADABLE_LINE` placeholder. */
  badLines = 0;
  /** Physical lines consumed, header included (for placeholder line numbers). */
  #lines = 0;
  /** Bytes consumed through the last complete line. */
  offset = 0;
  readonly #decoder = new TextDecoder("utf-8");

  /**
   * Feeds bytes that start at `this.offset`. Returns how many new events were added. Only whole lines are
   * consumed; the rest (a line still being written) is ignored and re-read next time.
   */
  push(bytes: Uint8Array): number {
    const last = bytes.lastIndexOf(NL);
    if (last < 0) return 0;
    const text = this.#decoder.decode(bytes.subarray(0, last + 1));
    this.offset += last + 1;
    let added = 0;
    const lines = text.split("\n");
    lines.pop(); // the empty string after the last newline
    for (const line of lines) {
      this.#lines++;
      const trimmed = line.trim();
      if (trimmed === "") continue;
      let value: unknown;
      try {
        value = JSON.parse(trimmed);
      } catch {
        value = undefined;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        this.#unreadable();
        added++;
        continue;
      }
      const obj = value as Record<string, unknown>;
      if (this.header === undefined && this.events.length === 0 && typeof obj.type !== "string") {
        const version = checkSchema(obj, "trajectory");
        if (!version.ok && version.reason === "newer")
          throw new TrajectoryUnsupportedError(version.found, version.supported);
        const { events: _ignored, ...header } = obj;
        this.header = header as TrajectoryHeader;
        continue;
      }
      if (typeof obj.type !== "string") {
        this.#unreadable();
        added++;
        continue;
      }
      this.events.push(obj as TrajectoryEvent);
      added++;
    }
    return added;
  }

  #unreadable(): void {
    this.badLines++;
    this.events.push({ type: UNREADABLE_LINE, line: this.#lines });
  }

  reset(): void {
    this.header = undefined;
    this.events = [];
    this.badLines = 0;
    this.offset = 0;
    this.#lines = 0;
  }

  get trajectory(): Trajectory {
    return { ...(this.header ?? {}), events: this.events };
  }
}

/** Parses a whole JSONL document. A trailing line without a newline is treated as complete here. */
export function parseTrajectoryJsonl(text: string): Trajectory {
  const t = new JsonlTrajectory();
  t.push(new TextEncoder().encode(text.endsWith("\n") ? text : `${text}\n`));
  return t.trajectory;
}

export interface ReadResult {
  added: number;
  /** True when the reader started over (first read, the server ignored Range, or the file was replaced). */
  reset: boolean;
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;
const UNSATISFIED = /^bytes \*\/(\d+)$/;

/** Reads a trajectory JSONL over HTTP, resuming with `Range: bytes=<offset>-` after the first read. */
export class TrajectoryReader {
  readonly parsed = new JsonlTrajectory();
  /** Turned off after a server answers a Range request with a full body; later reads fetch the whole file. */
  rangeSupported = true;

  constructor(
    readonly url: string,
    readonly fetchImpl: FetchLike,
  ) {}

  /** The tail of the read queue: reads run one at a time, in call order. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Bumped by `reset()` and every applied result, so a stale result can tell it no longer applies. */
  #generation = 0;
  #closed = false;

  get trajectory(): Trajectory {
    return this.parsed.trajectory;
  }

  /**
   * Changes whenever a read applied anything (new lines, a partial line consumed later, a restart). Callers compare
   * it with what they last showed instead of trusting one read's `added`: a read whose result a caller dropped
   * still changed the parsed trajectory.
   */
  get version(): number {
    return this.#generation;
  }

  /**
   * Reads what is new. Calls are serialized: a read starts after the previous one settles, so two overlapping
   * calls (an effect re-run while a fetch is in flight) cannot push the same bytes twice. After `close()`, reads
   * resolve with nothing added and change nothing.
   */
  read(): Promise<ReadResult> {
    const run = this.#queue.then(
      () => this.#readOnce(),
      () => this.#readOnce(),
    );
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Stops applying results; an in-flight read finishes without touching the parsed trajectory. */
  close(): void {
    this.#closed = true;
  }

  async #readOnce(): Promise<ReadResult> {
    if (this.#closed) return { added: 0, reset: false };
    return this.#fetchOnce(this.#generation);
  }

  /** True when a result fetched under `generation` may still be applied. */
  #current(generation: number): boolean {
    return !this.#closed && generation === this.#generation;
  }

  async #fetchOnce(generation: number): Promise<ReadResult> {
    const offset = this.parsed.offset;
    if (offset === 0 || !this.rangeSupported) return this.#full(generation);
    const res = await this.fetchImpl(this.url, { headers: { Range: `bytes=${offset}-` }, cache: "no-store" });
    if (res.status === 404 || res.status === 410) throw new TrajectoryMissingError(this.url);
    if (res.status === 416) {
      // Nothing new, unless the file is now shorter than what we have (rewritten): start over.
      const m = UNSATISFIED.exec(res.headers.get("Content-Range") ?? "");
      if (m?.[1] !== undefined && Number(m[1]) < offset) return this.#full(generation);
      return { added: 0, reset: false };
    }
    if (res.status === 206) {
      const m = CONTENT_RANGE.exec(res.headers.get("Content-Range") ?? "");
      if (m && Number(m[1]) !== offset) return this.#full(generation);
      if (m?.[3] && m[3] !== "*" && Number(m[3]) < offset) return this.#full(generation);
      const bytes = new Uint8Array(await res.arrayBuffer());
      // The bytes start at `offset`; apply them only if nothing moved the offset meanwhile.
      if (!this.#current(generation) || this.parsed.offset !== offset) return { added: 0, reset: false };
      this.#generation++;
      return { added: this.parsed.push(bytes), reset: false };
    }
    if (res.ok) {
      // The server ignored Range and sent the whole file.
      this.rangeSupported = false;
      return this.#apply(new Uint8Array(await res.arrayBuffer()), generation);
    }
    throw new Error(`HTTP ${res.status} reading ${this.url}`);
  }

  async #full(generation: number): Promise<ReadResult> {
    const res = await this.fetchImpl(this.url, { cache: "no-store" });
    if (res.status === 404 || res.status === 410) throw new TrajectoryMissingError(this.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} reading ${this.url}`);
    return this.#apply(new Uint8Array(await res.arrayBuffer()), generation);
  }

  /** Applies a whole-file body. When it extends what we have, only the tail is parsed; otherwise start over. */
  #apply(bytes: Uint8Array, generation: number): ReadResult {
    if (!this.#current(generation)) return { added: 0, reset: false };
    this.#generation++;
    const had = this.parsed.offset;
    if (had > 0 && bytes.length >= had) {
      return { added: this.parsed.push(bytes.subarray(had)), reset: false };
    }
    this.parsed.reset();
    return { added: this.parsed.push(bytes), reset: true };
  }
}
