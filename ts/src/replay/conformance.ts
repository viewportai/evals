/**
 * Replay vectors (spec/conformance/replay): the semantics both languages must share byte for byte. One `op` per
 * vector:
 * - `redact`: `maskSecrets(input)`.
 * - `store`: an upstream response -> its stored form, the replayed bytes, and whether the live bytes were untouched.
 * - `egress`: what a session does with a connection (`serve`, `allow`, `block`).
 * - `blocked`: connection attempts through a transport that serves recordings -> how many strict replay counted, and
 *   the verdict message.
 * - `mode`: `resolveMode` -> the mode and the warning.
 * - `ci`: `isCi(vars)` -> whether the environment is a CI run.
 * - `child_env`: `blackholeEnv(allow_hosts)`.
 * - `orphan`: a session-less connection while strict sessions are open -> the decision and each session's count.
 * The Python twin is `_replay/_conformance.py`.
 */
import { msg } from "../messages.js";
import { resolveMode } from "../run/mode.js";
import { isCi, type Mode } from "../run/runner.js";
import { blackholeEnv, maskSecrets } from "./normalize.js";
import { blockedTargets } from "./redact.js";
import { decideEgress, ReplaySession, refuse, serve, serveWire, storedResponse } from "./session.js";
import type { Exchange, ReplayMode } from "./types.js";

export interface ReplayVector {
  name: string;
  op: "redact" | "store" | "egress" | "blocked" | "mode" | "ci" | "child_env" | "orphan";
  vars?: Record<string, string>;
  sessions?: Array<{ allow_hosts?: string[] }>;
  input?: string;
  response?: { status: number; headers?: Record<string, string>; body_text?: string; body_base64?: string };
  mode?: string;
  hosts?: string[];
  allow_hosts?: string[];
  host?: string;
  port?: number;
  attempts?: Array<{ host: string; port: number; transport: string }>;
  ci?: boolean;
  flag?: Mode;
  env?: Mode;
  config?: Mode;
  ci_override?: boolean;
  expected?: unknown;
}

const bytesOf = (r: NonNullable<ReplayVector["response"]>): Uint8Array =>
  r.body_base64 !== undefined
    ? new Uint8Array(Buffer.from(r.body_base64, "base64"))
    : new TextEncoder().encode(r.body_text ?? "");

const base64 = (chunks: readonly Uint8Array[]): string => Buffer.concat(chunks).toString("base64");

const sessionFor = (v: ReplayVector): ReplaySession =>
  new ReplaySession({
    mode: (v.mode ?? "replay") as ReplayMode,
    hosts: v.hosts ?? [],
    allowHosts: v.allow_hosts ?? [],
  });

export function runReplayVector(v: ReplayVector): unknown {
  switch (v.op) {
    case "redact":
      return maskSecrets(v.input ?? "");
    case "store": {
      const r = v.response ?? { status: 200 };
      const body = bytesOf(r);
      const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, x]) => [k.toLowerCase(), x]));
      const wire = { status: r.status, headers, body };
      const stored = storedResponse(wire);
      const exchange: Exchange = { key: "", method: "POST", host: "h", path: "/", request: {}, response: stored };
      const replayed = serve(exchange, true);
      return {
        stored,
        live_untouched: base64(serveWire(wire).chunks) === Buffer.from(body).toString("base64"),
        replayed: { headers: replayed.headers, body_base64: base64(replayed.chunks) },
      };
    }
    case "egress":
      return sessionFor(v).egress(v.host ?? "", v.port ?? 443);
    case "blocked": {
      const s = sessionFor(v);
      // A transport that serves recordings (fetch, httpx) refuses only `block`; the socket floor's stricter rule is
      // covered by the transport tests.
      for (const a of v.attempts ?? []) if (s.egress(a.host, a.port) === "block") s.block(a.host, a.port, a.transport);
      return {
        blocked: s.blocked.length,
        message: s.blocked.length ? msg("verdict.replay_blocked", { targets: blockedTargets(s.blocked) }) : null,
      };
    }
    case "mode": {
      const r = resolveMode({
        ci: v.ci ?? false,
        flag: v.flag,
        env: v.env,
        config: v.config,
        ciOverride: v.ci_override,
      });
      return r.warning === undefined ? { mode: r.mode } : { mode: r.mode, warning: r.warning };
    }
    case "ci":
      return { ci: isCi(v.vars ?? {}) };
    case "child_env":
      return blackholeEnv(v.allow_hosts ?? []);
    case "orphan": {
      const sessions = (v.sessions ?? []).map(
        (x) => new ReplaySession({ mode: "replay", allowHosts: x.allow_hosts ?? [] }),
      );
      const egress = decideEgress(sessions, v.host ?? "", v.port ?? 443, false);
      if (egress === "block") refuse(sessions, v.host ?? "", v.port ?? 443, "net");
      return { egress, blocked: sessions.map((x) => x.blocked.length) };
    }
    default:
      throw new Error(`replay vector ${v.name}: unknown op ${String(v.op)}`);
  }
}
