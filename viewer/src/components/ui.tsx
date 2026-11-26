/**
 * Small primitives in the Viewport visual language (console/DESIGN.md 9.3): warm paper, ink as primary, semantic
 * tones with soft and line variants, 4px radius, Inter for UI and JetBrains Mono for ids and args. Every class is a
 * literal string so a host's Tailwind content scan over dist finds it.
 */
import {
  RiAlertLine,
  RiCheckboxBlankCircleLine,
  RiCheckboxCircleFill,
  RiCloseCircleFill,
  RiErrorWarningLine,
  RiIndeterminateCircleLine,
  RiLoader4Line,
} from "@remixicon/react";
import { type ClassValue, clsx } from "clsx";
import { type KeyboardEvent, type ReactNode, useId, useRef } from "react";
import { twMerge } from "tailwind-merge";
import { segments } from "../text/visible.js";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export type Tone = "success" | "danger" | "warning" | "neutral" | "live" | "muted";

/** Maps run, case, attempt and assertion statuses to one tone. Unknown statuses are neutral. */
export function toneOf(status: string | boolean | undefined): Tone {
  if (status === true) return "success";
  if (status === false) return "danger";
  switch (status) {
    case "pass":
    case "passed":
    case "xfail":
    case "approved":
    case "allowed":
    case "same":
      return "success";
    case "fail":
    case "failed":
    case "error":
    case "xpass":
    case "denied":
    case "removed":
      return "danger";
    case "running":
      return "live";
    case "waiting":
    case "pending":
    case "incomplete":
    case "interrupted":
    case "expired":
    case "changed":
      return "warning";
    case "skip":
    case "cancelled":
      return "muted";
    default:
      return "neutral";
  }
}

const STATUS_LABEL: Record<string, string> = {
  pass: "pass",
  fail: "fail",
  error: "error",
  skip: "skipped",
  xfail: "expected fail",
  xpass: "unexpected pass",
  running: "running",
  pending: "pending",
  incomplete: "incomplete",
  passed: "passed",
  failed: "failed",
  interrupted: "interrupted",
};

export const statusLabel = (s: string): string => STATUS_LABEL[s] ?? s;

const DOT: Record<Tone, string> = {
  success: "bg-success",
  danger: "bg-danger",
  warning: "bg-warning",
  neutral: "bg-muted",
  live: "bg-ink animate-pulse motion-reduce:animate-none",
  muted: "bg-transparent ring-1 ring-inset ring-border-strong",
};

const TEXT: Record<Tone, string> = {
  success: "text-success-ink",
  danger: "text-danger-ink",
  warning: "text-warning-ink",
  neutral: "text-muted",
  live: "text-ink",
  muted: "text-muted",
};

/** The one status treatment: a dot plus text (`● running`, `● fail`, `○ skipped`). */
export function Status({ status, label, className }: { status: string; label?: string; className?: string }) {
  const tone = toneOf(status);
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", TEXT[tone], className)}>
      <span aria-hidden="true" className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", DOT[tone])} />
      {label ?? statusLabel(status)}
    </span>
  );
}

const PILL: Record<Tone, string> = {
  success: "border-success-line bg-success-soft text-success-ink",
  danger: "border-danger-line bg-danger-soft text-danger-ink",
  warning: "border-warning-line bg-warning-soft text-warning-ink",
  neutral: "border-border bg-surface-2 text-muted",
  live: "border-border-strong bg-surface text-ink",
  muted: "border-border bg-surface text-muted",
};

/** The landing's pill (RunPreview `.p-pill`): verdict and state badges. */
export function Pill({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2 py-0.5 text-[11.5px] font-medium leading-4",
        PILL[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Pass/fail icon for result lists. */
export function ResultIcon({ status, className }: { status: string | boolean; className?: string }) {
  const tone = toneOf(status);
  const cls = cn("shrink-0", TEXT[tone], className);
  if (tone === "success") return <RiCheckboxCircleFill aria-hidden="true" size={15} className={cls} />;
  if (tone === "danger") return <RiCloseCircleFill aria-hidden="true" size={15} className={cls} />;
  if (tone === "live")
    return (
      <RiLoader4Line aria-hidden="true" size={15} className={cn(cls, "animate-spin motion-reduce:animate-none")} />
    );
  if (tone === "warning") return <RiErrorWarningLine aria-hidden="true" size={15} className={cls} />;
  if (tone === "muted") return <RiIndeterminateCircleLine aria-hidden="true" size={15} className={cls} />;
  return <RiCheckboxBlankCircleLine aria-hidden="true" size={15} className={cls} />;
}

/**
 * Agent-written text, safely: rendered as text (never HTML, never a link), with invisible and control characters
 * shown as small labeled tokens. `multiline` keeps LF and TAB as layout.
 */
export function Visible({
  text,
  multiline = false,
  className,
}: {
  text: string;
  multiline?: boolean;
  className?: string;
}) {
  const segs = segments(text, { keepNewlines: multiline });
  if (segs.length === 1 && segs[0]?.kind === "text") return <span className={className}>{segs[0].text}</span>;
  return (
    <span className={className}>
      {segs.map((s, i) =>
        s.kind === "text" ? (
          <span key={i}>{s.text}</span>
        ) : (
          <abbr
            key={i}
            title={`Hidden character U+${s.code.toString(16).toUpperCase().padStart(4, "0")}`}
            className="mx-px inline-block rounded-[3px] border border-warning-line bg-warning-soft px-[3px] align-baseline font-mono text-[0.75em] font-medium leading-[1.3] text-warning-ink no-underline"
          >
            {s.label}
          </abbr>
        ),
      )}
    </span>
  );
}

/** A notice for empty, missing, unsupported and error states. */
export function Notice({
  tone = "neutral",
  title,
  children,
  className,
}: {
  tone?: "neutral" | "danger" | "warning";
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  const box = {
    neutral: "border-border bg-surface",
    danger: "border-danger-line bg-danger-soft",
    warning: "border-warning-line bg-warning-soft",
  }[tone];
  const icon = {
    neutral: "text-muted",
    danger: "text-danger-ink",
    warning: "text-warning-ink",
  }[tone];
  return (
    <div
      role={tone === "neutral" ? "status" : "alert"}
      className={cn("flex gap-3 rounded-lg border px-4 py-3.5", box, className)}
    >
      <RiAlertLine aria-hidden="true" size={16} className={cn("mt-0.5 shrink-0", icon)} />
      <div className="min-w-0 text-[13px] leading-5">
        <p className="font-medium text-ink">{title}</p>
        {children ? <div className="mt-0.5 text-muted">{children}</div> : null}
      </div>
    </div>
  );
}

/** Skeleton lines while a document loads. */
export function Loading({ label = "Loading", lines = 4 }: { label?: string; lines?: number }) {
  return (
    <div role="status" aria-live="polite" className="space-y-2.5 py-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className={cn("h-3 rounded-sm bg-surface-2", i % 3 === 0 ? "w-2/3" : i % 3 === 1 ? "w-5/6" : "w-1/2")}
        />
      ))}
    </div>
  );
}

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  /** Small count or status after the label. */
  meta?: ReactNode;
}

/**
 * ARIA tabs with RunPreview's keyboard model: arrows move and select, Home and End jump. Selection is controlled
 * by the host route, so each tab change goes through `onSelect` (which navigates).
 */
export function Tabs<T extends string>({
  items,
  selected,
  onSelect,
  label,
  idBase,
  className,
}: {
  items: ReadonlyArray<TabItem<T>>;
  selected: T;
  onSelect: (id: T) => void;
  label: string;
  idBase: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (e: KeyboardEvent, i: number): void => {
    const n = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    const j =
      e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : n ? (i + n + items.length) % items.length : -1;
    if (j < 0) return;
    e.preventDefault();
    const item = items[j];
    if (!item) return;
    onSelect(item.id);
    refs.current[j]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn("-mb-px flex gap-5 overflow-x-auto border-b border-border [scrollbar-width:none]", className)}
    >
      {items.map((t, i) => {
        const on = t.id === selected;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${t.id}`}
            aria-selected={on}
            aria-controls={`${idBase}-panel`}
            tabIndex={on ? 0 : -1}
            onClick={() => onSelect(t.id)}
            onKeyDown={(e) => onKey(e, i)}
            className={cn(
              "-mb-px flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-0.5 pb-2.5 pt-1 text-[13.5px] font-medium outline-none transition-colors focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-primary/40 motion-reduce:transition-none",
              on ? "border-ink text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {t.label}
            {t.meta}
          </button>
        );
      })}
    </div>
  );
}

/** Ruled key-value list, like RunPreview's `.p-kv`. */
export function KeyValues({ items, className }: { items: Array<[ReactNode, ReactNode]>; className?: string }) {
  return (
    <dl className={cn("grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] text-[13px]", className)}>
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="border-t border-border py-1.5 pr-4 text-muted first-of-type:border-t-0">{k}</dt>
          <dd className="min-w-0 border-t border-border py-1.5 [overflow-wrap:anywhere] first-of-type:border-t-0">
            {v}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Small mono tag, like RunPreview's step tags. */
export function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded-[3px] border border-border px-1.5 font-mono text-[10.5px] leading-4 text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** A labelled section heading inside a panel (`.p-dh`). */
export function SectionLabel({ children, className, id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <h3 id={id} className={cn("text-xs font-medium text-muted", className)}>
      {children}
    </h3>
  );
}

export function useStableId(prefix: string): string {
  return `${prefix}${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
}
