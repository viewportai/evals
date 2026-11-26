/**
 * Synchronous file primitives for the results directory. Synchronous on purpose: live hooks run inside the agent's
 * event sink, and ordering (header before events, whole lines, index after verdict) matters more than throughput.
 *
 * - `writeAtomic`: a dotfile temp in the same directory, then rename, so readers never see a partial file and
 *   servers (which refuse dotfiles) never serve the temp. On Windows a rename over a file someone holds open (a
 *   reader, an antivirus scan) fails with EPERM, EBUSY or EACCES for a moment, so it is retried briefly.
 * - `withLock`: an exclusive lock file created with `O_EXCL`. Python takes the same lock file the same way, so a
 *   TypeScript run and a Python run never lose each other's index updates. A lock older than `staleMs` belongs to
 *   a process that died mid-update and is broken.
 */
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { ViewportError } from "@viewportai/core";

export function writeAtomic(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text);
    renameSyncWithRetry(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // already renamed or never created
    }
    throw err;
  }
}

const errno = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

const waiter = new Int32Array(new SharedArrayBuffer(4));
/** Block the thread for `ms` milliseconds (lock back-off and rename retries only). */
export const sleepSync = (ms: number): void => void Atomics.wait(waiter, 0, 0, ms);

const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/** `renameSync`, retried for up to about 2.5 seconds while Windows reports the target busy. */
export function renameSyncWithRetry(from: string, to: string, attempts = 10): void {
  for (let i = 1; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (i >= attempts || !BUSY.has(errno(err) ?? "")) throw err;
      sleepSync(Math.min(10 * 2 ** i, 500));
    }
  }
}

export interface LockOptions {
  /** Give up after this long. Default 10 s. */
  timeoutMs?: number;
  /** Break a lock whose file is older than this. Default 30 s. */
  staleMs?: number;
}

/** Run `fn` while holding `<dir>/<name>` exclusively. Throws `evals.results_locked` after `timeoutMs`. */
export function withLock<T>(dir: string, name: string, fn: () => T, options: LockOptions = {}): T {
  const { timeoutMs = 10_000, staleMs = 30_000 } = options;
  const path = join(dir, name);
  mkdirSync(dir, { recursive: true });
  const started = performance.now();
  let fd: number | undefined;
  for (let wait = 2; fd === undefined; wait = Math.min(wait * 2, 50)) {
    try {
      fd = openSync(path, "wx");
    } catch (err) {
      // Windows reports EPERM, not EEXIST, while a released lock file is still being deleted.
      if (errno(err) !== "EEXIST" && !(process.platform === "win32" && errno(err) === "EPERM")) throw err;
      try {
        if (Date.now() - statSync(path).mtimeMs > staleMs) {
          unlinkSync(path);
          continue;
        }
      } catch (e) {
        if (errno(e) !== "ENOENT") throw e;
        continue; // released between our open and stat
      }
      if (performance.now() - started > timeoutMs)
        throw new ViewportError("evals.results_locked", `${path} is held by another process; try again`);
      sleepSync(wait + Math.random() * wait);
    }
  }
  try {
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, host: hostname() })}\n`);
    } finally {
      closeSync(fd);
    }
    return fn();
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // broken as stale by another process; nothing to release
    }
  }
}
