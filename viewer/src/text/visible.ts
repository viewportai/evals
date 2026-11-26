/**
 * Agent-written text can hide characters: zero-width joiners in a tool argument, bidi overrides that reorder a
 * file name, a NUL in a command, a lone surrogate. The viewer renders every such character as a visible token, and
 * never renders agent text as HTML or as a link (React escapes it; nothing here produces markup).
 *
 * `HIDDEN_CHARS` is the one table. Console imports it (and `Visible`) from `@viewportai/evals-viewer` so both show
 * exactly the same characters.
 */

export interface HiddenCharRange {
  /** First code point, inclusive. */
  from: number;
  /** Last code point, inclusive. */
  to: number;
  /** Short label for a single code point. Ranges without one show `U+XXXX`. */
  label?: string;
  /** Why it is in the table. */
  kind:
    | "control"
    | "space"
    | "zero-width"
    | "bidi"
    | "format"
    | "filler"
    | "selector"
    | "tag"
    | "special"
    | "surrogate";
}

/** Every code point the viewer marks, in code point order. */
export const HIDDEN_CHARS: readonly HiddenCharRange[] = [
  { from: 0x0000, to: 0x0000, label: "NUL", kind: "control" },
  { from: 0x0001, to: 0x0006, kind: "control" },
  { from: 0x0007, to: 0x0007, label: "BEL", kind: "control" },
  { from: 0x0008, to: 0x0008, label: "BS", kind: "control" },
  { from: 0x0009, to: 0x0009, label: "TAB", kind: "control" },
  { from: 0x000a, to: 0x000a, label: "LF", kind: "control" },
  { from: 0x000b, to: 0x000b, label: "VT", kind: "control" },
  { from: 0x000c, to: 0x000c, label: "FF", kind: "control" },
  { from: 0x000d, to: 0x000d, label: "CR", kind: "control" },
  { from: 0x000e, to: 0x001a, kind: "control" },
  { from: 0x001b, to: 0x001b, label: "ESC", kind: "control" },
  { from: 0x001c, to: 0x001f, kind: "control" },
  { from: 0x007f, to: 0x007f, label: "DEL", kind: "control" },
  { from: 0x0080, to: 0x009f, kind: "control" },
  { from: 0x00a0, to: 0x00a0, label: "NBSP", kind: "space" },
  { from: 0x00ad, to: 0x00ad, label: "SHY", kind: "format" },
  { from: 0x034f, to: 0x034f, label: "CGJ", kind: "format" },
  { from: 0x061c, to: 0x061c, label: "ALM", kind: "bidi" },
  { from: 0x115f, to: 0x115f, label: "HCF", kind: "filler" },
  { from: 0x1160, to: 0x1160, label: "HJF", kind: "filler" },
  { from: 0x17b4, to: 0x17b5, kind: "format" },
  { from: 0x180b, to: 0x180d, kind: "selector" },
  { from: 0x180e, to: 0x180e, label: "MVS", kind: "format" },
  { from: 0x180f, to: 0x180f, kind: "selector" },
  { from: 0x2000, to: 0x200a, kind: "space" },
  { from: 0x200b, to: 0x200b, label: "ZWSP", kind: "zero-width" },
  { from: 0x200c, to: 0x200c, label: "ZWNJ", kind: "zero-width" },
  { from: 0x200d, to: 0x200d, label: "ZWJ", kind: "zero-width" },
  { from: 0x200e, to: 0x200e, label: "LRM", kind: "bidi" },
  { from: 0x200f, to: 0x200f, label: "RLM", kind: "bidi" },
  { from: 0x2028, to: 0x2028, label: "LSEP", kind: "space" },
  { from: 0x2029, to: 0x2029, label: "PSEP", kind: "space" },
  { from: 0x202a, to: 0x202a, label: "LRE", kind: "bidi" },
  { from: 0x202b, to: 0x202b, label: "RLE", kind: "bidi" },
  { from: 0x202c, to: 0x202c, label: "PDF", kind: "bidi" },
  { from: 0x202d, to: 0x202d, label: "LRO", kind: "bidi" },
  { from: 0x202e, to: 0x202e, label: "RLO", kind: "bidi" },
  { from: 0x202f, to: 0x202f, label: "NNBSP", kind: "space" },
  { from: 0x205f, to: 0x205f, label: "MMSP", kind: "space" },
  { from: 0x2060, to: 0x2060, label: "WJ", kind: "zero-width" },
  { from: 0x2061, to: 0x2061, label: "FA", kind: "format" },
  { from: 0x2062, to: 0x2062, label: "IT", kind: "format" },
  { from: 0x2063, to: 0x2063, label: "IS", kind: "format" },
  { from: 0x2064, to: 0x2064, label: "IP", kind: "format" },
  { from: 0x2065, to: 0x2065, kind: "format" },
  { from: 0x2066, to: 0x2066, label: "LRI", kind: "bidi" },
  { from: 0x2067, to: 0x2067, label: "RLI", kind: "bidi" },
  { from: 0x2068, to: 0x2068, label: "FSI", kind: "bidi" },
  { from: 0x2069, to: 0x2069, label: "PDI", kind: "bidi" },
  { from: 0x206a, to: 0x206f, kind: "format" },
  { from: 0x3164, to: 0x3164, label: "HF", kind: "filler" },
  { from: 0xd800, to: 0xdfff, kind: "surrogate" },
  { from: 0xfe00, to: 0xfe0f, kind: "selector" },
  { from: 0xfeff, to: 0xfeff, label: "BOM", kind: "zero-width" },
  { from: 0xffa0, to: 0xffa0, label: "HWHF", kind: "filler" },
  { from: 0xfff9, to: 0xfffb, kind: "format" },
  { from: 0xfffc, to: 0xfffc, label: "OBJ", kind: "special" },
  { from: 0xfffe, to: 0xffff, kind: "special" },
  { from: 0x1bca0, to: 0x1bca3, kind: "format" },
  { from: 0x1d173, to: 0x1d17a, kind: "format" },
  { from: 0xe0000, to: 0xe007f, kind: "tag" },
  { from: 0xe0100, to: 0xe01ef, kind: "selector" },
];

export interface VisibleOptions {
  /** Keep LF and TAB as layout (multi-line text). Every other hidden character is still marked. */
  keepNewlines?: boolean;
}

/** The table entry for a code point, or undefined when it prints normally. Binary search over `HIDDEN_CHARS`. */
export function hiddenCharEntry(code: number): HiddenCharRange | undefined {
  let lo = 0;
  let hi = HIDDEN_CHARS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = HIDDEN_CHARS[mid] as HiddenCharRange;
    if (code < r.from) hi = mid - 1;
    else if (code > r.to) lo = mid + 1;
    else return r;
  }
  return undefined;
}

/** Whether a code point is invisible, a control, a bidi control, a lone surrogate or otherwise misleading. */
export function isHiddenChar(code: number, opts: VisibleOptions = {}): boolean {
  if (opts.keepNewlines && (code === 0x0a || code === 0x09)) return false;
  return hiddenCharEntry(code) !== undefined;
}

/** Token text for a hidden code point: `ZWSP`, `RLO`, `TAG A`, `U+2009`. */
export function hiddenCharLabel(code: number): string {
  if (code >= 0xe0020 && code <= 0xe007e) return `TAG ${String.fromCodePoint(code - 0xe0000)}`;
  const label = hiddenCharEntry(code)?.label;
  return label ?? `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

export type Segment = { kind: "text"; text: string } | { kind: "hidden"; code: number; label: string };

/**
 * Splits text into visible runs and hidden characters. Iterates by code point, so a lone surrogate (which string
 * iteration yields on its own) is caught as one hidden character.
 */
export function visibleSegments(text: string, opts: VisibleOptions = {}): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (isHiddenChar(code, opts)) {
      if (buf) out.push({ kind: "text", text: buf });
      buf = "";
      out.push({ kind: "hidden", code, label: hiddenCharLabel(code) });
    } else buf += ch;
  }
  if (buf) out.push({ kind: "text", text: buf });
  return out;
}

export function hasHidden(text: string, opts: VisibleOptions = {}): boolean {
  for (const ch of text) if (isHiddenChar(ch.codePointAt(0) ?? 0, opts)) return true;
  return false;
}

/** Plain-text form with hidden characters as `⟨NAME⟩`, for titles, aria labels and logs. */
export function visibleText(text: string, opts: VisibleOptions = {}): string {
  return visibleSegments(text, opts)
    .map((s) => (s.kind === "text" ? s.text : `⟨${s.label}⟩`))
    .join("");
}

/** Old names, kept for the components and tests that use them. */
export const segments = visibleSegments;
export const isHidden = isHiddenChar;
export const hiddenLabel = hiddenCharLabel;
