import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FetchLike } from "../src/data/client.js";

export const FIXTURES = resolve(import.meta.dirname, "../fixtures/results");
export const WRITER_SAMPLE = resolve(import.meta.dirname, "../fixtures/writer-sample");
export const SCHEMAS = resolve(import.meta.dirname, "../../spec/schemas");

export interface Call {
  url: string;
  range: string | null;
}

/**
 * A fetch over a directory, served under `prefix` with the static server's rules: JSON and JSONL only, Range
 * support, 404 otherwise. `override` replaces a file's bytes (a growing trajectory). Records every call.
 */
export function dirFetch(
  dir: string,
  opts: { prefix?: string; override?: (rel: string) => Uint8Array | undefined; ignoreRange?: boolean } = {},
): FetchLike & { calls: Call[] } {
  const prefix = opts.prefix ?? "/results/";
  const calls: Call[] = [];
  const f = (async (input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    calls.push({ url: input, range });
    const path = new URL(input, "http://localhost").pathname;
    if (!path.startsWith(prefix)) return new Response("not found", { status: 404 });
    const rel = decodeURIComponent(path.slice(prefix.length));
    let body = opts.override?.(rel);
    if (!body) {
      const file = join(dir, rel);
      if (!/\.jsonl?$/.test(rel) || !existsSync(file) || !statSync(file).isFile())
        return new Response("not found", { status: 404 });
      body = new Uint8Array(readFileSync(file));
    }
    if (range && !opts.ignoreRange) {
      const m = /^bytes=(\d+)-$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      if (start >= body.length)
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${body.length}` } });
      return new Response(body.slice(start) as BodyInit, {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${body.length - 1}/${body.length}` },
      });
    }
    return new Response(body as BodyInit, { status: 200 });
  }) as FetchLike & { calls: Call[] };
  f.calls = calls;
  return f;
}

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
