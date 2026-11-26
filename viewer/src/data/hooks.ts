import { useEffect, useRef, useState } from "react";
import { useViewer } from "../context.js";
import type { Trajectory } from "../contract/types.js";
import { type DocName, type Load, loadJson } from "./client.js";
import { TrajectoryMissingError, TrajectoryReader, TrajectoryUnsupportedError } from "./trajectory.js";

/**
 * Loads one JSON document. `poll` re-reads it every `pollMs` (2 s): `true` polls while set, a predicate polls while
 * the latest document satisfies it (a run whose status is `running`). When `true` turns false the effect reads once
 * more, so the final state lands. A failed poll keeps the last good data on screen and keeps polling.
 */
export function useDoc<T>(
  url: string | undefined,
  name: DocName,
  poll: boolean | ((data: T) => boolean) = false,
): Load<T> {
  const { fetch, pollMs } = useViewer();
  const [state, setState] = useState<Load<T>>({ state: "loading" });
  const shownUrl = useRef<string | undefined>(undefined);
  const pollRef = useRef(poll);
  pollRef.current = poll;
  const pollKey = typeof poll === "function" ? "while" : poll;

  useEffect(() => {
    if (url === undefined) return;
    if (shownUrl.current !== url) {
      shownUrl.current = url;
      setState({ state: "loading" });
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      const next = await loadJson<T>(fetch, url, name);
      if (!alive) return;
      setState((prev) => {
        if (next.state === "error" && prev.state === "ok") return prev;
        if (next.state === "ok" && prev.state === "ok" && sameJson(prev.data, next.data)) return prev;
        return next;
      });
      const p = pollRef.current;
      const again = typeof p === "function" ? (next.state === "ok" ? p(next.data) : next.state === "error") : p;
      if (again) timer = setTimeout(() => void tick(), pollMs);
    };
    void tick();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [url, name, pollKey, fetch, pollMs]);

  return url === undefined ? { state: "loading" } : state;
}

const sameJson = (a: unknown, b: unknown): boolean => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

export type TrajectoryLoad =
  | { state: "loading" }
  | { state: "ok"; trajectory: Trajectory; badLines: number; version: number }
  | { state: "missing"; url: string }
  | { state: "unsupported"; url: string; found: number; supported: number }
  | { state: "error"; url: string; message: string };

/**
 * Loads `attempt-<n>.trajectory.jsonl`. With `live`, re-reads every `pollMs` using an HTTP Range from the last
 * complete line; the file may not exist yet while the attempt starts, which keeps polling.
 */
export function useTrajectory(url: string | undefined, live = false): TrajectoryLoad {
  const { fetch, pollMs } = useViewer();
  const [state, setState] = useState<TrajectoryLoad>({ state: "loading" });
  const reader = useRef<TrajectoryReader | undefined>(undefined);

  useEffect(() => {
    if (url === undefined) return;
    if (reader.current?.url !== url || reader.current.fetchImpl !== fetch) {
      // A replaced reader stops applying results, so an in-flight read cannot write into old state.
      reader.current?.close();
      reader.current = new TrajectoryReader(url, fetch);
      setState({ state: "loading" });
    }
    const r = reader.current;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      try {
        // Every effect run, including the one after live turns off, ends with a read whose result is applied.
        await r.read();
        if (!alive) return;
        // Compare the reader's version with what is shown, not this read's `added`: an earlier read whose result
        // was dropped (live turned off mid-poll) may already have parsed lines that are not on screen yet.
        setState((prev) =>
          prev.state === "ok" && prev.version === r.version
            ? prev
            : {
                state: "ok",
                trajectory: { ...r.trajectory, events: [...r.trajectory.events] },
                badLines: r.parsed.badLines,
                version: r.version,
              },
        );
      } catch (err) {
        if (!alive) return;
        if (err instanceof TrajectoryUnsupportedError) {
          setState({ state: "unsupported", url, found: err.found, supported: err.supported });
          return;
        }
        if (err instanceof TrajectoryMissingError)
          setState((prev) => (prev.state === "ok" ? prev : { state: "missing", url }));
        else {
          const message = err instanceof Error ? err.message : String(err);
          setState((prev) => (prev.state === "ok" ? prev : { state: "error", url, message }));
        }
      }
      if (live && alive) timer = setTimeout(() => void tick(), pollMs);
    };
    void tick();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [url, live, fetch, pollMs]);

  // Effect re-runs (live turning off) keep the reader: its reads are serialized, so they cannot overlap.
  useEffect(
    () => () => {
      reader.current?.close();
      reader.current = undefined;
    },
    [],
  );

  return url === undefined ? { state: "loading" } : state;
}

/** Re-renders on browser history changes; returns the current path plus query. For hosts without a router. */
export function useBrowserLocation(): string {
  const read = (): string =>
    typeof window === "undefined" ? "/" : `${window.location.pathname}${window.location.search}`;
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const on = (): void => setLoc(read());
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  return loc;
}
