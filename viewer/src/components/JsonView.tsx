/**
 * JSON in the landing's warm monochrome code theme (src/ui/code-theme.ts): ink for values, muted keys, one warm
 * accent for literals, dim punctuation. Strings go through <Visible>, so hidden characters show as tokens and
 * nothing is ever parsed as HTML or turned into a link.
 */
import { useState } from "react";
import { cn, Visible } from "./ui.js";

type Tok = { k: "key" | "str" | "lit" | "punct" | "plain"; v: string };
type Line = Tok[];

const IND = "  ";

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function jsonLines(value: unknown): Line[] {
  const out: Line[] = [];
  const walk = (v: unknown, depth: number, prefix: Tok[], suffix: string): void => {
    const pad: Tok = { k: "plain", v: IND.repeat(depth) };
    const tail: Tok[] = suffix ? [{ k: "punct", v: suffix }] : [];
    if (Array.isArray(v)) {
      if (v.length === 0) return void out.push([pad, ...prefix, { k: "punct", v: "[]" }, ...tail]);
      out.push([pad, ...prefix, { k: "punct", v: "[" }]);
      v.forEach((item, i) => walk(item, depth + 1, [], i < v.length - 1 ? "," : ""));
      out.push([pad, { k: "punct", v: "]" }, ...tail]);
      return;
    }
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length === 0) return void out.push([pad, ...prefix, { k: "punct", v: "{}" }, ...tail]);
      out.push([pad, ...prefix, { k: "punct", v: "{" }]);
      entries.forEach(([key, item], i) =>
        walk(
          item,
          depth + 1,
          [
            { k: "key", v: quote(key) },
            { k: "punct", v: ": " },
          ],
          i < entries.length - 1 ? "," : "",
        ),
      );
      out.push([pad, { k: "punct", v: "}" }, ...tail]);
      return;
    }
    let tok: Tok;
    if (typeof v === "string") tok = { k: "str", v: quote(v) };
    else if (v === undefined) tok = { k: "lit", v: "undefined" };
    else tok = { k: "lit", v: String(v) };
    out.push([pad, ...prefix, tok, ...tail]);
  };
  walk(value, 0, [], "");
  return out;
}

const TOK: Record<Tok["k"], string> = {
  key: "text-[#66665f] dark:text-[#b0b0a8]",
  str: "text-[#8a4f12] dark:text-[#e0a866]",
  lit: "text-[#8a4f12] dark:text-[#e0a866]",
  punct: "text-[#8f8f88] dark:text-[#85857e]",
  plain: "",
};

export interface JsonViewProps {
  value: unknown;
  /** Lines shown before "Show all". */
  maxLines?: number;
  className?: string;
  label?: string;
}

export function JsonView({ value, maxLines = 40, className, label }: JsonViewProps) {
  const [all, setAll] = useState(false);
  const lines = jsonLines(value);
  const shown = all ? lines : lines.slice(0, maxLines);
  return (
    <div className={cn("min-w-0 rounded-md border border-border bg-surface", className)}>
      <pre
        aria-label={label}
        className="overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-[1.65] text-ink [tab-size:2]"
      >
        {shown.map((line, i) => (
          <div key={i} className="whitespace-pre">
            {line.map((t, j) =>
              t.k === "str" || t.k === "key" ? (
                <Visible key={j} text={t.v} className={TOK[t.k]} />
              ) : (
                <span key={j} className={TOK[t.k]}>
                  {t.v}
                </span>
              ),
            )}
          </div>
        ))}
      </pre>
      {lines.length > maxLines ? (
        <button
          type="button"
          onClick={() => setAll((a) => !a)}
          className="w-full border-t border-border px-3 py-1.5 text-left text-xs text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
        >
          {all ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      ) : null}
    </div>
  );
}
