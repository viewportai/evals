/**
 * Writing YAML that core's loader (`@viewportai/core/yaml`) reads back to the same value. Writing only: every read
 * goes through core. `flowValue` renders one value inline (what `--accept` splices into a case file), `dumpYaml` a
 * whole document in block style (what `migrate` writes). Deterministic: the same value always gives the same text.
 * Python's `viewportai.evals._yaml_write.flow_value` renders byte-identical flow values.
 *
 * Strings are plain when core reads the plain text back as the same string, else quoted: single quotes when the
 * string holds `"` but no `'` and nothing to escape, double quotes otherwise. In block style a multi-line string is a
 * `|-` literal when it can be. Numbers print like ECMAScript.
 */
import { formatNumber, isPlainObject, MAX_SAFE_INTEGER } from "@viewportai/core";

const NULL = /^(?:~|null|Null|NULL|)$/;
const BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/;
const INT10 = /^[-+]?[0-9]+$/;
const INT8 = /^0o[0-7]+$/;
const INT16 = /^0x[0-9a-fA-F]+$/;
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const SPECIAL = /^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/;
/** Plain text core reads as something other than a string. */
const RESOLVES = [NULL, BOOL, INT10, INT8, INT16, FLOAT, SPECIAL];
/** Characters a plain scalar cannot start with. */
const INDICATORS = " -?:,[]{}#&*!|>'\"%@`";
/** Characters that end a plain scalar in flow context. */
const FLOW_STOP = /[,[\]{}]/;
const NAMED: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\t": "\\t",
  "\r": "\\r",
  "\b": "\\b",
  "\f": "\\f",
};

/** Characters core refuses raw (or reads differently), so they are written as escapes in double quotes. */
function mustEscape(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0xfeff ||
    cp === 0xfffe ||
    cp === 0xffff
  );
}

function codePointsOf(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (cp >= 0xd800 && cp <= 0xdfff) throw new Error(`cannot write a lone surrogate (U+${hex(cp, 4)}) as YAML`);
    out.push(cp);
  }
  return out;
}

const hex = (cp: number, width: number) => cp.toString(16).toUpperCase().padStart(width, "0");

function plainOk(s: string, cps: readonly number[], flow: boolean): boolean {
  if (s === "" || cps.some(mustEscape)) return false;
  if (INDICATORS.includes(s[0] as string)) return false;
  if (s.endsWith(" ") || s.endsWith(":") || s.includes(": ") || s.includes(" #")) return false;
  if (flow && FLOW_STOP.test(s)) return false;
  if (s.startsWith("---") || s.startsWith("...") || s === "<<") return false;
  return !RESOLVES.some((r) => r.test(s));
}

/** A string as a YAML scalar (`flow`: safe inside `[ ]` and `{ }` too). */
export function yamlString(s: string, flow = false): string {
  const cps = codePointsOf(s);
  if (plainOk(s, cps, flow)) return s;
  if (s.includes('"') && !s.includes("'") && !cps.some(mustEscape)) return `'${s}'`;
  return quoted(cps);
}

/** A string as a double-quoted YAML scalar, always (safe in block and flow context alike). */
export function doubleQuoted(s: string): string {
  return quoted(codePointsOf(s));
}

/**
 * Untrusted text for a `# ...` comment: every character core treats as a line break or refuses raw (control
 * characters, NEL, U+2028, U+2029, BOM) is written as a `\xHH` or `\uHHHH` escape, so the comment stays one line and
 * cannot add keys to the document. Python's `comment_text` gives the same text.
 */
export function commentText(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (mustEscape(cp) || (cp >= 0xd800 && cp <= 0xdfff)) out += cp <= 0xff ? `\\x${hex(cp, 2)}` : `\\u${hex(cp, 4)}`;
    else out += ch;
  }
  return out;
}

function quoted(cps: readonly number[]): string {
  let out = '"';
  for (const cp of cps) {
    const ch = String.fromCodePoint(cp);
    const named = NAMED[ch];
    if (named !== undefined) out += named;
    else if (mustEscape(cp)) out += cp <= 0xff ? `\\x${hex(cp, 2)}` : `\\u${hex(cp, 4)}`;
    else out += ch;
  }
  return `${out}"`;
}

function leaf(v: unknown, flow: boolean): string | undefined {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`cannot write ${v} as YAML (not JSON)`);
    if (Number.isInteger(v) && Math.abs(v) > MAX_SAFE_INTEGER)
      throw new Error(`cannot write ${formatNumber(v)} as YAML: core reads integers only within +/-(2^53 - 1)`);
    return formatNumber(v);
  }
  if (typeof v === "string") return yamlString(v, flow);
  if (Array.isArray(v)) return v.length === 0 ? "[]" : undefined;
  if (isPlainObject(v)) return entries(v).length === 0 ? "{}" : undefined;
  throw new Error(`cannot write a ${typeof v} as YAML (not JSON)`);
}

const entries = (o: Record<string, unknown>) => Object.entries(o).filter(([, v]) => v !== undefined);

/** One value inline: a scalar, `[ a, b ]` or `{ k: v }` (empty: `[]`, `{}`). */
export function flowValue(v: unknown): string {
  const scalar = leaf(v, true);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(v)) return `[ ${v.map(flowValue).join(", ")} ]`;
  const o = v as Record<string, unknown>;
  return `{ ${entries(o)
    .map(([k, x]) => `${yamlString(k, true)}: ${flowValue(x)}`)
    .join(", ")} }`;
}

/**
 * A multi-line string as a `|-` literal block, its lines indented `indent`: when it has no final line break, does not
 * start with a space or line break (the indentation is detected from the first line), and needs no other escape.
 */
function literal(v: unknown, indent: number): string[] | undefined {
  if (typeof v !== "string" || !v.includes("\n") || v.endsWith("\n") || v.startsWith(" ") || v.startsWith("\n")) return;
  if (codePointsOf(v).some((cp) => cp !== 0x0a && mustEscape(cp))) return;
  const pad = " ".repeat(indent);
  return v.split("\n").map((line) => (line === "" ? "" : `${pad}${line}`));
}

function blockLines(v: unknown, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  if (Array.isArray(v)) {
    for (const item of v) {
      const text = literal(item, indent + 2);
      if (text !== undefined) {
        out.push(`${pad}- |-`, ...text);
        continue;
      }
      const scalar = leaf(item, false);
      if (scalar !== undefined) {
        out.push(`${pad}- ${scalar}`);
        continue;
      }
      const start = out.length;
      blockLines(item, indent + 2, out);
      out[start] = `${pad}- ${(out[start] as string).slice(indent + 2)}`;
    }
    return;
  }
  for (const [k, x] of entries(v as Record<string, unknown>)) {
    const key = `${pad}${yamlString(k)}:`;
    const text = literal(x, indent + 2);
    if (text !== undefined) {
      out.push(`${key} |-`, ...text);
      continue;
    }
    const scalar = leaf(x, false);
    if (scalar !== undefined) out.push(`${key} ${scalar}`);
    else {
      out.push(key);
      blockLines(x, indent + 2, out);
    }
  }
}

/** A whole document in block style, two-space indent, ending in a line break. Comments are not part of a value. */
export function dumpYaml(v: unknown): string {
  return `${dumpLines(v, 0).join("\n")}\n`;
}

/** `v` as block lines indented `indent` (a scalar or empty collection is one line). */
export function dumpLines(v: unknown, indent: number): string[] {
  const scalar = leaf(v, false);
  if (scalar !== undefined) return [`${" ".repeat(indent)}${scalar}`];
  const out: string[] = [];
  blockLines(v, indent, out);
  return out;
}
