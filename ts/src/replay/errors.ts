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
