// TODO: subclass core's ViewportError once @viewportai/core is importable.

/** A request in `replay` mode had no recorded response. The message carries a diff against the closest recording. */
export class ReplayMissError extends Error {
  readonly code = "evals.recording_miss";
  override readonly name = "ReplayMissError";

  constructor(
    message: string,
    readonly key: string,
    readonly method: string,
    readonly host: string,
    readonly path: string,
    /** Up to five `path: recorded -> live` lines; empty when there is nothing to compare against. */
    readonly diff: readonly string[],
  ) {
    super(message);
  }
}

/** `assertConsumed()` found recorded exchanges the run never requested. */
export class ReplayUnusedError extends Error {
  readonly code = "evals.recording_unused";
  override readonly name = "ReplayUnusedError";

  constructor(
    message: string,
    readonly unused: number,
  ) {
    super(message);
  }
}

/**
 * Strict replay refused a connection that has no recording: a host outside the provider list, or a transport replay
 * cannot serve. Thrown into the caller and also counted on the session, so a run fails even when the agent
 * swallows the error.
 */
export class ReplayBlockedError extends Error {
  readonly code = "evals.replay_blocked";
  override readonly name = "ReplayBlockedError";

  constructor(
    readonly host: string,
    readonly port: number,
    readonly transport: string,
    /** True when the scope had already ended (a timer or stray promise outlived it). */
    readonly afterScope = false,
  ) {
    super(afterScope ? endedMessage(host, port, transport) : blockedMessage(host, port, transport));
  }
}

/** The message for a connection made after its replay scope ended. The Python twin renders the same text. */
export function endedMessage(host: string, port: number, transport: string): string {
  return (
    `replay blocked a connection to ${hostPort(host, port)} (${transport}) made after its replay scope ended. ` +
    "Await the agent's work inside the scope; nothing outside it is recorded or served."
  );
}

/** `host:port`, with an IPv6 host in brackets. */
export const hostPort = (host: string, port: number): string => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** The message for a blocked connection. The Python twin renders the same text. */
export function blockedMessage(host: string, port: number, transport: string): string {
  return (
    `replay blocked a live connection to ${hostPort(host, port)} (${transport}). Replay only serves recorded responses. ` +
    "If this is a model provider, add its host to replay.hosts and re-record; if it is your own service, add it to " +
    "replay.allow_hosts or fake it."
  );
}
