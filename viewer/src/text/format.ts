/** Number, time and value formatting. Pure, locale fixed to en-US so screens and tests agree. */

const int = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export const formatInt = (n: number): string => int.format(n);

export function formatTokens(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "-";
  if (Math.abs(n) >= 100_000) return `${(n / 1000).toFixed(0)}k`;
  return int.format(n);
}

/** Dollars with enough precision for per-call model costs: $0.0034, $0.031, $1.24, $1,204. */
export function formatCost(usd: number | undefined | null): string {
  if (usd === undefined || usd === null || !Number.isFinite(usd)) return "-";
  const sign = usd < 0 ? "-" : "";
  const a = Math.abs(usd);
  if (a === 0) return "$0";
  if (a < 0.0001) return `${sign}<$0.0001`;
  if (a < 0.01) return `${sign}$${a.toFixed(4)}`;
  if (a < 1) return `${sign}$${a.toFixed(3)}`;
  if (a < 1000) return `${sign}$${a.toFixed(2)}`;
  return `${sign}$${int.format(a)}`;
}

/**
 * A run's cost as the CLI prints it: dollars rounded half up to 10 decimals, trailing zeros trimmed ($0.001899,
 * $0.0000004), so a tiny cost never shows as $0.
 */
export function formatUsd(usd: number | undefined | null): string {
  if (usd === undefined || usd === null || !Number.isFinite(usd)) return "-";
  const digits = Math.abs(usd)
    .toFixed(10)
    .replace(/\.?0+$/, "");
  return `${usd < 0 && digits !== "0" ? "-" : ""}$${digits}`;
}

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

/** A duration: 12 ms, 840 ms, 1.2 s, 14 s, 3m 4s, 1h 12m, 2d 4h. */
export function formatDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "-";
  const a = Math.abs(ms);
  const sign = ms < 0 ? "-" : "";
  if (a < S) return `${sign}${Math.round(a)} ms`;
  if (a < 10 * S) return `${sign}${(a / S).toFixed(1)} s`;
  if (a < M && Math.round(a / S) < 60) return `${sign}${Math.round(a / S)} s`;
  if (a < H) {
    const m = Math.max(1, Math.floor(a / M));
    const s = Math.round((a - m * M) / S);
    return s === 60 ? `${sign}${m + 1}m` : `${sign}${m}m${s ? ` ${s}s` : ""}`;
  }
  if (a < D) {
    const h = Math.floor(a / H);
    const m = Math.round((a - h * H) / M);
    return m === 60 ? `${sign}${h + 1}h` : `${sign}${h}h${m ? ` ${m}m` : ""}`;
  }
  const d = Math.floor(a / D);
  const h = Math.round((a - d * D) / H);
  return h === 24 ? `${sign}${d + 1}d` : `${sign}${d}d${h ? ` ${h}h` : ""}`;
}

/** A timeline offset: 0.0s, 0.9s, 12.4s, 3m 4s, 2d 4h (always compact, no spaces before units). */
export function formatOffset(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const a = Math.max(0, ms);
  if (a < M) return `${(a / S).toFixed(1)}s`;
  return formatDuration(a).replace(/ (s|ms)$/, "$1");
}

export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
}

/** "3 min ago" style, against `now`. Falls back to the date when older than a week. */
export function formatRelative(iso: string | undefined | null, now: number = Date.now()): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const diff = now - t;
  if (diff < 0) return formatDateTime(iso);
  if (diff < 45 * S) return "just now";
  if (diff < H) return `${Math.round(diff / M)} min ago`;
  if (diff < D) return `${Math.round(diff / H)} h ago`;
  if (diff < 7 * D) return `${Math.round(diff / D)} d ago`;
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** `evr_01JDQ7X9K2M4N8P0` to `evr_01JDQ7…`: prefix plus the first six id characters. */
export function shortId(id: string, keep = 6): string {
  const i = id.indexOf("_");
  const head = i >= 0 ? id.slice(0, i + 1) : "";
  const body = i >= 0 ? id.slice(i + 1) : id;
  return body.length > keep + 1 ? `${head}${body.slice(0, keep)}…` : id;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A compact one-line preview of a JSON value for timeline rows: `{ order_id: "A-1002", amount: 900 }`. Truncated
 * at `max` characters. The result is plain text; callers render it through `<Visible>` so hidden characters show.
 */
export function preview(value: unknown, max = 80): string {
  const out = previewInner(value, 0);
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function previewInner(value: unknown, depth: number): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  // Quotes and backslashes are escaped; control and invisible characters stay raw so <Visible> can mark them.
  if (typeof value === "string") return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (depth > 1) return `[…${value.length}]`;
    return `[${value.map((v) => previewInner(v, depth + 1)).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    if (depth > 1) return "{…}";
    return `{ ${entries.map(([k, v]) => `${IDENT.test(k) ? k : JSON.stringify(k)}: ${previewInner(v, depth + 1)}`).join(", ")} }`;
  }
  return String(value);
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${formatInt(n)} ${n === 1 ? one : many}`;
}

/** Signed delta with a percentage: +412 (+12%), -$0.004 (-8%). */
export function formatDelta(
  baseline: number | null | undefined,
  candidate: number | null | undefined,
  fmt: (n: number) => string,
): { text: string; direction: "up" | "down" | "same" | "unknown" } {
  if (baseline === null || baseline === undefined || candidate === null || candidate === undefined)
    return { text: "-", direction: "unknown" };
  const d = candidate - baseline;
  if (d === 0) return { text: "no change", direction: "same" };
  const pct = baseline !== 0 ? ` (${d > 0 ? "+" : ""}${Math.round((d / baseline) * 100)}%)` : "";
  const abs = fmt(Math.abs(d)).replace(/^-/, "");
  return { text: `${d > 0 ? "+" : "-"}${abs}${pct}`, direction: d > 0 ? "up" : "down" };
}
