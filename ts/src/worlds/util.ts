/** Helpers shared by the fake packs. Python's `viewportai.evals.worlds._util` matches them line for line. */
import { compareCodePoints, foldCase } from "@viewportai/core";
import { WorldError } from "../world/world.js";

/** `C-3`: the first `<prefix><n>` not taken, counting from the number of existing ids plus one. */
export function nextId(prefix: string, taken: Readonly<Record<string, unknown>>): string {
  let n = Object.keys(taken).length + 1;
  while (Object.hasOwn(taken, `${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** Values of an id-keyed map, sorted by id (code point order, the same in both languages). */
export const sortedById = <T extends { id: string }>(map: Readonly<Record<string, T>>): T[] =>
  Object.values(map).sort((a, b) => compareCodePoints(a.id, b.id));

/** The entry with this id, or a `not_found` WorldError naming the kind. */
export function need<T>(map: Readonly<Record<string, T>>, id: string, kind: string): T {
  if (!Object.hasOwn(map, id)) throw new WorldError("not_found", `no ${kind} ${id}`);
  return map[id] as T;
}

/** Case-insensitive substring test with core's Unicode case folding. */
export const containsFolded = (haystack: string | null | undefined, needle: string): boolean =>
  typeof haystack === "string" && foldCase(haystack).includes(foldCase(needle));

/** Equal under core's Unicode case folding. */
export const sameFolded = (a: string, b: string): boolean => foldCase(a) === foldCase(b);

/** Set a key as own data, so a user-chosen id like `__proto__` is just a key. */
export function put<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

const EMAIL = /^[^@ \t\r\n]+@[^@ \t\r\n]+\.[^@ \t\r\n]+$/;

/** A plausible email address, or an `invalid_argument` WorldError. */
export function checkEmail(value: string, field: string): string {
  if (!EMAIL.test(value))
    throw new WorldError("invalid_argument", `${field} is not an email address: ${JSON.stringify(value)}`);
  return value;
}
