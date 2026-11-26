/**
 * The active replay session, scoped by AsyncLocalStorage, and the process-wide registry of strict sessions. Kept
 * apart from the interceptors so capture code (the `wrap()` helpers) can find the session without loading undici.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ReplaySession } from "./session.js";

export const als = new AsyncLocalStorage<ReplaySession>();

/** Marks traffic the harness makes on purpose (upstream calls for a session, judges): never blocked. */
export const bypass = new AsyncLocalStorage<true>();

/** The session active in the current async context, if any. */
export const currentSession = (): ReplaySession | undefined => als.getStore();

/**
 * Run `fn` with no active session: its traffic goes straight to the network, even while another scope replays
 * strictly. For the harness's own calls (recording upstream, judges); agent code never runs here.
 */
export const outsideReplay = <T>(fn: () => T): T => bypass.run(true, () => als.exit(fn));

/** Strict sessions with an open scope, with their open-scope counts. */
const strictScopes = new Map<ReplaySession, number>();

/** Strict sessions whose scope is open anywhere in the process. */
export const activeStrictSessions = (): ReplaySession[] => [...strictScopes.keys()];

/** Count one open scope of `session` (and register it as strict when it is). Pair with `leaveScope`. */
export function enterScope(session: ReplaySession): void {
  session.open();
  if (session.strict) strictScopes.set(session, (strictScopes.get(session) ?? 0) + 1);
}

export function leaveScope(session: ReplaySession): void {
  session.release();
  const n = strictScopes.get(session);
  if (n === undefined) return;
  if (n <= 1) strictScopes.delete(session);
  else strictScopes.set(session, n - 1);
}

/**
 * The strict sessions a connection from the current context answers to: the context's own session when it has one
 * (and it is strict), otherwise every strict session open in the process. Empty means no blocking applies.
 */
export function governingSessions(): ReplaySession[] {
  if (bypass.getStore() === true) return [];
  const session = als.getStore();
  if (session !== undefined) return session.strict || session.closed ? [session] : [];
  return activeStrictSessions();
}

/** Register the host of a client's base URL with the active session, so its calls record and replay. */
export function registerClientHost(baseURL: unknown): void {
  const session = als.getStore();
  if (session === undefined) return;
  if (typeof baseURL === "string" || baseURL instanceof URL) session.addHost(baseURL);
}
