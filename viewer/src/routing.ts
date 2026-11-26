/**
 * The viewer's routes, relative to the host's `basePath`. No router: the host owns history; the viewer parses the
 * location it is given and builds hrefs the host's `link` and `navigate` receive.
 *
 *   /                                   run list           ?page=<older index file>
 *   /runs/<run>                         run detail         ?status=failing|passing|all&tag=<tag>
 *   /runs/<run>/cases/<case>            case view          ?attempt=<n>&tab=timeline|world|invariants|diff|assertions&event=<position>
 */

export const CASE_TABS = ["timeline", "world", "invariants", "diff", "assertions"] as const;
export type CaseTab = (typeof CASE_TABS)[number];

export type CaseFilter = "all" | "failing" | "passing";

export type Route =
  | { name: "runs"; page?: string }
  | { name: "run"; run: string; status: CaseFilter; tag?: string }
  | { name: "case"; run: string; case: string; attempt?: number; tab: CaseTab; event?: number }
  | { name: "not-found"; path: string };

const normBase = (basePath: string): string => {
  let b = basePath.trim();
  if (!b.startsWith("/")) b = `/${b}`;
  return b.replace(/\/+$/, "");
};

const decode = (s: string): string | undefined => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/** Parses a location (`/evals/src_1/runs/evr_1?status=failing`, or a full URL) relative to `basePath`. */
export function parseRoute(location: string, basePath: string): Route {
  let pathAndQuery = location;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(location);
  if (scheme) pathAndQuery = location.slice(scheme[0].length) || "/";
  const hashAt = pathAndQuery.indexOf("#");
  if (hashAt >= 0) pathAndQuery = pathAndQuery.slice(0, hashAt);
  const q = pathAndQuery.indexOf("?");
  const pathname = q >= 0 ? pathAndQuery.slice(0, q) : pathAndQuery;
  const search = new URLSearchParams(q >= 0 ? pathAndQuery.slice(q + 1) : "");
  const base = normBase(basePath);
  let rest: string;
  if (base === "") rest = pathname;
  else if (pathname === base) rest = "/";
  else if (pathname.startsWith(`${base}/`)) rest = pathname.slice(base.length);
  else return { name: "not-found", path: pathname };

  const parts = rest.split("/").filter((p) => p !== "");
  const decoded = parts.map(decode);
  if (decoded.some((p) => p === undefined)) return { name: "not-found", path: pathname };
  const seg = decoded as string[];

  if (seg.length === 0) {
    const page = search.get("page");
    return page ? { name: "runs", page } : { name: "runs" };
  }
  if (seg[0] === "runs" && seg.length === 2 && seg[1]) {
    const s = search.get("status");
    const status: CaseFilter = s === "failing" || s === "passing" ? s : "all";
    const tag = search.get("tag");
    return tag ? { name: "run", run: seg[1], status, tag } : { name: "run", run: seg[1], status };
  }
  if (seg[0] === "runs" && seg.length === 4 && seg[1] && seg[2] === "cases" && seg[3]) {
    const tabParam = search.get("tab");
    const tab = (CASE_TABS as readonly string[]).includes(tabParam ?? "") ? (tabParam as CaseTab) : "timeline";
    const route: Route = { name: "case", run: seg[1], case: seg[3], tab };
    const a = Number(search.get("attempt"));
    if (Number.isInteger(a) && a > 0) route.attempt = a;
    const ev = search.get("event");
    if (ev !== null && /^\d+$/.test(ev)) route.event = Number(ev);
    return route;
  }
  return { name: "not-found", path: pathname };
}

/** Builds the href for a route under `basePath`. */
export function hrefFor(route: Route, basePath: string): string {
  const base = normBase(basePath);
  const enc = encodeURIComponent;
  const qs = (params: Record<string, string | number | undefined>): string => {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") s.set(k, String(v));
    const str = s.toString();
    return str ? `?${str}` : "";
  };
  switch (route.name) {
    case "runs":
      return `${base}/${qs({ page: route.page })}`;
    case "run":
      return `${base}/runs/${enc(route.run)}${qs({ status: route.status === "all" ? undefined : route.status, tag: route.tag })}`;
    case "case":
      return `${base}/runs/${enc(route.run)}/cases/${enc(route.case)}${qs({
        attempt: route.attempt,
        tab: route.tab === "timeline" ? undefined : route.tab,
        event: route.event,
      })}`;
    case "not-found":
      return `${base}/`;
  }
}
