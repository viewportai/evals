/** What the CLI touches outside itself, injectable so every command runs in process under test. */
import type { Writer } from "../report/types.js";

export interface CliIo {
  stdout: Writer;
  stderr: Writer;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Stops `--watch`. The binary wires it to SIGINT. */
  signal?: AbortSignal;
  now?: () => Date;
}

export const defaultIo = (): CliIo => ({
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: process.cwd(),
  env: process.env,
});

/** Exit codes (DESIGN 5). */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** A command-line mistake: printed with usage hints, exit code 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** Prints a loader warning (a skipped file that looks like a mistyped case) as `warning: ...` on stderr. */
export const warnTo =
  (io: CliIo) =>
  (message: string): void =>
    void io.stderr.write(`warning: ${message}\n`);
