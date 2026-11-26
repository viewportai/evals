import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { ViewerProvider } from "../src/context.js";
import { useTrajectory } from "../src/data/hooks.js";
import { dirFetch, enc } from "./helpers.js";

const HEADER = '{"id":"trj_1","started_at":"2026-11-25T10:00:00.000Z"}';
const msg = (t: string): string => `{"type":"message","role":"user","content":"${t}"}`;

describe("useTrajectory", () => {
  it("keeps the events a poll parsed while live turned off (review M-B): the hook ends with what the file has", async () => {
    let body = `${HEADER}\n${msg("a")}\n`;
    const inner = dirFetch("/nowhere", { override: () => enc(body) });
    const gates: Array<() => void> = [];
    let gate = false;
    const fetch = async (u: string, init?: RequestInit) => {
      if (gate) await new Promise<void>((resolve) => gates.push(resolve));
      return inner(u, init);
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ViewerProvider fetch={fetch} pollMs={10}>
        {children}
      </ViewerProvider>
    );
    const { result, rerender } = renderHook(({ live }) => useTrajectory("/results/a.jsonl", live), {
      wrapper,
      initialProps: { live: true },
    });
    await waitFor(() => expect(result.current.state).toBe("ok"));
    const count = (): number => (result.current.state === "ok" ? result.current.trajectory.events.length : -1);
    expect(count()).toBe(1);

    // The file grows; the next poll's fetch is held in flight.
    body = `${HEADER}\n${msg("a")}\n${msg("b")}\n`;
    gate = true;
    await waitFor(() => expect(gates.length).toBe(1));
    // The run ends while that poll is in flight: live turns off, the effect re-runs.
    rerender({ live: false });
    gate = false;
    await act(async () => {
      gates.shift()?.();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(count()).toBe(2);
  });

  it("applies a file that was replaced with fewer events", async () => {
    let body = `${HEADER}\n${msg("a")}\n${msg("b")}\n`;
    const fetch = dirFetch("/nowhere", { override: () => enc(body) });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ViewerProvider fetch={fetch} pollMs={10}>
        {children}
      </ViewerProvider>
    );
    const { result } = renderHook(() => useTrajectory("/results/a.jsonl", true), { wrapper });
    await waitFor(() => expect(result.current.state === "ok" && result.current.trajectory.events.length).toBe(2));
    body = `${HEADER}\n${msg("z")}\n`;
    await waitFor(() =>
      expect(result.current.state === "ok" && result.current.trajectory.events.map((e) => e.content)).toEqual(["z"]),
    );
  });
});
