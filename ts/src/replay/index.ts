/**
 * Model-boundary record and replay: a VCR for model providers.
 *
 * ```ts
 * const session = new ReplaySession({ mode: "auto", exchanges: fixture.runs[0]?.exchanges ?? [] });
 * const answer = await withReplay(session, () => agent.run("Refund order 42"));
 * if (session.recordedCount > 0) console.log(`recorded ${session.recordedCount} model calls, this spent money`);
 * fixture.runs[0].exchanges = [...session.exchanges];
 * ```
 */

export { ReplayBlockedError, ReplayMissError, ReplayUnusedError } from "./errors.js";
export { currentSession, installReplay, outsideReplay, uninstallReplay, withReplay } from "./intercept.js";
export { matchKey, stableJson } from "./key.js";
export { DEFAULT_HOSTS, DEFAULT_IGNORE, maskSecrets } from "./normalize.js";
export type { ReplayProxy, ReplayProxyOptions } from "./proxy.js";
export { startReplayProxy, UPSTREAM_HEADER } from "./proxy.js";
export {
  blockedTargets,
  maskEvent,
  maskedPaths,
  maskedWarning,
  maskHeader,
  maskTrajectory,
  redactPayload,
  warnMasked,
} from "./redact.js";
export { isTransientStatus, ReplaySession } from "./session.js";
export type {
  Exchange,
  JsonValue,
  ReplayBlocked,
  ReplayMiss,
  ReplayMode,
  ReplaySessionOptions,
  ServedResponse,
  SseEvent,
  Upstream,
  WireRequest,
  WireResponse,
} from "./types.js";
