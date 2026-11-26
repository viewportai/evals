/**
 * Paths at the boundary. Every path that is stored (fixtures, results, verdicts), compared, printed or used as an id
 * is POSIX (`/` separators), so the same run writes the same bytes on Windows, macOS and Linux, in both languages.
 * Filesystem access keeps using `node:path`; these helpers only convert at the edges.
 *
 * Each helper takes the path flavor as its last argument (`node:path` by default) so tests can feed `path.win32`
 * inputs on any OS. On POSIX a backslash is a legal file name character, so it is only a separator under win32.
 */

import { rename } from "node:fs/promises";
import nodePath from "node:path";

/** `node:path`, `path.posix` or `path.win32`. */
export type PathFlavor = Pick<typeof nodePath, "sep" | "relative" | "resolve" | "isAbsolute">;

/** `p` with `/` separators: `C:\a\b` -> `C:/a/b` under win32, unchanged under POSIX. */
export const toPosix = (p: string, flavor: PathFlavor = nodePath): string =>
  flavor.sep === "\\" ? p.replaceAll("\\", "/") : p;

/** `to` relative to `from`, POSIX. Empty when they are the same directory; absolute when on another drive. */
export const posixRelative = (from: string, to: string, flavor: PathFlavor = nodePath): string =>
  toPosix(flavor.relative(from, to), flavor);

/**
 * How a path is shown to people: relative to `cwd` when given, POSIX, `.` for `cwd` itself. A relative `p` is
 * relative to the process working directory, as for any file API.
 */
export function showPath(p: string, cwd?: string, flavor: PathFlavor = nodePath): string {
  if (cwd === undefined) return toPosix(p, flavor);
  return posixRelative(cwd, p, flavor) || ".";
}

/**
 * True when `child` is `parent` or inside it. Uses `relative`, so separators, `..` segments, trailing slashes and
 * (under win32) drive letter and case differences are handled; never a raw string prefix test.
 */
export function isWithin(parent: string, child: string, flavor: PathFlavor = nodePath): boolean {
  const rel = flavor.relative(parent, child);
  return rel === "" || (!flavor.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${flavor.sep}`));
}

/** True when `a` and `b` name the same location (case-insensitive under win32). */
export const samePath = (a: string, b: string, flavor: PathFlavor = nodePath): boolean => flavor.relative(a, b) === "";

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * `rename`, retried while Windows reports the target busy (an antivirus scan, an indexer or a reader holding it
 * open). POSIX rename over an existing file is atomic and never hits these codes, so this costs nothing there.
 */
export async function renameWithRetry(from: string, to: string, attempts = 10): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (i >= attempts || !RETRYABLE.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await new Promise((r) => setTimeout(r, Math.min(10 * 2 ** i, 500)));
    }
  }
}
