import { describe, expect, it } from "vitest";
import {
  JsonlTrajectory,
  parseTrajectoryJsonl,
  TrajectoryMissingError,
  TrajectoryReader,
  TrajectoryUnsupportedError,
  UNREADABLE_LINE,
} from "../src/data/trajectory.js";
import { dirFetch, enc } from "./helpers.js";

const HEADER =
  '{"$schema":"https://getviewport.com/schemas/trajectory/v1.json","id":"trj_1","started_at":"2026-11-25T10:00:00.000Z"}';
const ev = (id: string, extra = ""): string => `{"type":"tool_call","id":"${id}","tool_name":"t"${extra}}`;

describe("JsonlTrajectory", () => {
  it("reads the header, then events, and only whole lines", () => {
    const t = new JsonlTrajectory();
    const text = `${HEADER}\n${ev("e1")}\n${ev("e2").slice(0, 10)}`;
    expect(t.push(enc(text))).toBe(1);
    expect(t.header?.id).toBe("trj_1");
    expect(t.events.map((e) => e.id)).toEqual(["e1"]);
    expect(t.offset).toBe(enc(`${HEADER}\n${ev("e1")}\n`).length);
  });

  it("keeps a multi-byte character split across reads intact", () => {
    const t = new JsonlTrajectory();
    const line = enc(`${HEADER}\n${ev("e1", ',"args":{"q":"café \u{1F600}"}')}\n`);
    const cut = line.length - 4; // inside the emoji
    t.push(line.subarray(0, cut));
    t.push(line.subarray(t.offset));
    expect((t.events[0]?.args as { q: string }).q).toBe("café \u{1F600}");
  });

  it("keeps positions: an unreadable line becomes a placeholder, and repeated ids are kept for the timeline", () => {
    const t = parseTrajectoryJsonl(`${HEADER}\n${ev("e1")}\nnot json\n[1]\n{"no_type":1}\n${ev("e1")}\n${ev("e2")}`);
    expect(t.events.map((e) => e.type)).toEqual([
      "tool_call",
      UNREADABLE_LINE,
      UNREADABLE_LINE,
      UNREADABLE_LINE,
      "tool_call",
      "tool_call",
    ]);
    expect(t.events[1]).toMatchObject({ line: 3 });
    expect(t.events[5]?.id).toBe("e2");
  });

  it("works without a header line", () => {
    const t = parseTrajectoryJsonl(`${ev("e1")}\n`);
    expect(t.events).toHaveLength(1);
    expect(t.id).toBeUndefined();
  });

  it("refuses a newer trajectory major", () => {
    const t = new JsonlTrajectory();
    expect(() => t.push(enc('{"$schema":"https://getviewport.com/schemas/trajectory/v2.json"}\n'))).toThrow(
      TrajectoryUnsupportedError,
    );
  });

  it("resets", () => {
    const t = new JsonlTrajectory();
    t.push(enc(`${HEADER}\nbad\n`));
    t.reset();
    expect([t.events.length, t.offset, t.badLines, t.header]).toEqual([0, 0, 0, undefined]);
  });
});

describe("TrajectoryReader", () => {
  const file = (n: number): string => `${[HEADER, ...Array.from({ length: n }, (_, i) => ev(`e${i}`))].join("\n")}\n`;

  it("reads the whole file first, then resumes with Range from the last complete line", async () => {
    let body = `${file(2)}${ev("e2").slice(0, 8)}`;
    const f = dirFetch("/nowhere", { override: () => enc(body) });
    const r = new TrajectoryReader("/results/a.jsonl", f);
    expect(await r.read()).toEqual({ added: 2, reset: true });
    const offset = r.parsed.offset;
    body = file(4);
    expect(await r.read()).toEqual({ added: 2, reset: false });
    expect(f.calls.map((c) => c.range)).toEqual([null, `bytes=${offset}-`]);
    expect(r.trajectory.events.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3"]);
  });

  it("treats 416 as nothing new, and a shorter file as a replaced one", async () => {
    let body = file(3);
    const f = dirFetch("/nowhere", { override: () => enc(body) });
    const r = new TrajectoryReader("/results/a.jsonl", f);
    await r.read();
    expect(await r.read()).toEqual({ added: 0, reset: false });
    expect(f.calls[1]?.range).toMatch(/^bytes=\d+-$/);
    body = file(1);
    expect(await r.read()).toEqual({ added: 1, reset: true });
    expect(r.trajectory.events).toHaveLength(1);
  });

  it("falls back to full fetches when the server ignores Range", async () => {
    let body = file(1);
    const f = dirFetch("/nowhere", { override: () => enc(body), ignoreRange: true });
    const r = new TrajectoryReader("/results/a.jsonl", f);
    await r.read();
    body = file(3);
    expect(await r.read()).toEqual({ added: 2, reset: false });
    expect(r.rangeSupported).toBe(false);
    body = file(4);
    await r.read();
    expect(f.calls[2]?.range).toBeNull();
    expect(r.trajectory.events).toHaveLength(4);
  });

  it("starts over when a 206 does not start where it asked", async () => {
    const full = enc(file(3));
    const ranges: Array<string | null> = [];
    let first = true;
    const f = async (_u: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range");
      ranges.push(range);
      if (!range) {
        const body = first ? full.slice(0, enc(file(1)).length) : full;
        first = false;
        return new Response(body as BodyInit);
      }
      return new Response(full.slice(5) as BodyInit, {
        status: 206,
        headers: { "Content-Range": `bytes 5-${full.length - 1}/${full.length}` },
      });
    };
    const r = new TrajectoryReader("/a.jsonl", f);
    await r.read();
    await r.read();
    // The misplaced 206 is discarded and the whole file is read again.
    expect(ranges.map((x) => x !== null)).toEqual([false, true, false]);
    expect(r.trajectory.events.map((e) => e.id)).toEqual(["e0", "e1", "e2"]);
  });

  /** A fetch that waits until the test releases it, one call at a time. */
  function gated(inner: ReturnType<typeof dirFetch>) {
    const gates: Array<() => void> = [];
    const fetch = async (u: string, init?: RequestInit) => {
      await new Promise<void>((resolve) => gates.push(resolve));
      return inner(u, init);
    };
    const release = async (): Promise<void> => {
      for (let i = 0; i < 1000 && gates.length === 0; i++) await Promise.resolve();
      const open = gates.shift();
      if (!open) throw new Error("no fetch is waiting");
      open();
    };
    return { fetch, release, pending: () => gates.length };
  }

  it("serializes overlapping reads, so events are never appended twice (review H2)", async () => {
    // Events without ids would survive the timeline's dedupe and shift every position after them.
    const line = (t: string): string => `{"type":"message","role":"user","content":"${t}"}`;
    let body = `${HEADER}\n${line("a")}\n`;
    const inner = dirFetch("/nowhere", { override: () => enc(body) });
    const g = gated(inner);
    const r = new TrajectoryReader("/results/a.jsonl", g.fetch);
    const first = r.read();
    await g.release();
    await first;
    body = `${HEADER}\n${line("a")}\n${line("b")}\n${line("c")}\n`;
    const p1 = r.read();
    const p2 = r.read();
    await g.release();
    // The second read has not fetched yet: it waits for the first to apply its bytes.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await p1;
    await g.release();
    await p2;
    expect(r.trajectory.events.map((e) => e.content)).toEqual(["a", "b", "c"]);
    const ranges = inner.calls.map((c) => c.range);
    expect(ranges[1]).toMatch(/^bytes=\d+-$/);
    expect(ranges[2]).not.toBe(ranges[1]);
  });

  it("ignores results after close", async () => {
    const inner = dirFetch("/nowhere", { override: () => enc(`${HEADER}\n${ev("e1")}\n`) });
    const g = gated(inner);
    const r = new TrajectoryReader("/results/a.jsonl", g.fetch);
    const pending = r.read();
    for (let i = 0; i < 50 && g.pending() === 0; i++) await Promise.resolve();
    r.close();
    await g.release();
    expect(await pending).toEqual({ added: 0, reset: false });
    expect(r.trajectory.events).toHaveLength(0);
    expect(await r.read()).toEqual({ added: 0, reset: false });
  });

  it("drops a range result when the offset moved while it was in flight", async () => {
    // Serialization prevents this inside the reader; the offset check also guards writes from outside it.
    let body = `${HEADER}\n${ev("e1")}\n`;
    const inner = dirFetch("/nowhere", { override: () => enc(body) });
    const g = gated(inner);
    const r = new TrajectoryReader("/results/a.jsonl", g.fetch);
    const first = r.read();
    await g.release();
    await first;
    body = `${HEADER}\n${ev("e1")}\n${ev("e2")}\n`;
    const pending = r.read();
    for (let i = 0; i < 50 && g.pending() === 0; i++) await Promise.resolve();
    r.parsed.push(enc(`${ev("x")}\n`));
    await g.release();
    expect(await pending).toEqual({ added: 0, reset: false });
    expect(r.trajectory.events.map((e) => e.id)).toEqual(["e1", "x"]);
  });

  it("throws typed errors for a missing file and HTTP failures", async () => {
    const r = new TrajectoryReader("/results/none.jsonl", dirFetch("/nowhere"));
    await expect(r.read()).rejects.toBeInstanceOf(TrajectoryMissingError);
    const r2 = new TrajectoryReader("/x.jsonl", async () => new Response("", { status: 503 }));
    await expect(r2.read()).rejects.toThrow("HTTP 503");
  });
});
