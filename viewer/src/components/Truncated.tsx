import { RiFileCopyLine, RiScissorsCutLine } from "@remixicon/react";
import { useState } from "react";
import type { Truncation } from "../timeline/truncation.js";
import { Visible } from "./ui.js";

function CopyDigest({ digest, label }: { digest: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(digest);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs">
      <code className="min-w-0 select-all truncate font-mono text-[11.5px] text-ink" title={digest}>
        <Visible text={digest} />
      </code>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={`Copy the ${label} digest`}
        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-border bg-surface px-1.5 py-px text-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <RiFileCopyLine aria-hidden="true" size={12} />
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </span>
  );
}

function Chip() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-warning-line bg-warning-soft px-1.5 py-px font-medium text-warning-ink">
      <RiScissorsCutLine aria-hidden="true" size={12} />
      Truncated
    </span>
  );
}

/**
 * One truncated field, placed where the field renders: a labeled chip, the copyable sha256 of the full value, then
 * the kept prefix marked as cut. When nothing arrived (`{}`, `[]`, `null`, empty) it says so instead of showing the
 * placeholder as the value.
 */
export function TruncatedValue({ t }: { t: Truncation }) {
  const chars = typeof t.kept === "string" ? [...t.kept].length : 0;
  return (
    <div className="min-w-0 space-y-1.5" data-truncated={t.path}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <Chip />
        <span className="text-muted">
          {t.empty ? "Not shown, too large." : `Only the first ${chars.toLocaleString("en-US")} characters arrived.`}
        </span>
      </p>
      <p className="flex min-w-0 items-center gap-2 text-xs">
        <span className="shrink-0 text-muted">Full value</span>
        <CopyDigest digest={t.digest} label={t.path} />
      </p>
      {!t.empty && typeof t.kept === "string" ? (
        <div className="overflow-hidden rounded-md border border-dashed border-warning-line">
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap bg-surface px-3 py-2.5 font-mono text-[12px] leading-[1.65] text-ink [overflow-wrap:anywhere]">
            <Visible text={t.kept} multiline />
          </pre>
          <p className="border-t border-dashed border-warning-line bg-warning-soft px-3 py-1 text-[11px] text-warning-ink">
            Cut here. The rest of this value was not sent.
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Event-level note for truncated paths the detail view does not place at a field (`error.message`,
 * `input_messages`, attributes), or for an event marked truncated with no digests.
 */
export function TruncatedNote({ items, bare }: { items: Truncation[]; bare: boolean }) {
  return (
    <div
      className="space-y-1.5 rounded-md border border-dashed border-warning-line bg-warning-soft/50 px-3 py-2"
      data-truncated-note=""
    >
      <p className="flex flex-wrap items-center gap-2 text-xs text-warning-ink">
        <Chip />
        {bare && items.length === 0
          ? "Parts of this event were cut in transit; the writer named no fields."
          : "Parts of this event were cut in transit. Values shown at these paths are prefixes or placeholders."}
      </p>
      {items.length ? (
        <ul className="space-y-1">
          {items.map((t) => (
            <li
              key={t.path}
              className="grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs sm:grid-cols-[minmax(0,180px)_minmax(0,1fr)]"
            >
              <span className="min-w-0 truncate font-mono text-[11.5px] text-ink">
                <Visible text={t.path} />
                {t.empty ? <span className="font-sans text-muted"> not shown, too large</span> : null}
              </span>
              <CopyDigest digest={t.digest} label={t.path} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
