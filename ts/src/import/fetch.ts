/**
 * Online trace fetch, keys from each platform's standard environment variables. Verified against the public APIs on
 * 2026-11-25:
 *
 * - Langfuse: `GET /api/public/v2/observations?traceId=` (cursor pages; Basic auth with `LANGFUSE_PUBLIC_KEY` /
 *   `LANGFUSE_SECRET_KEY`; base `LANGFUSE_BASE_URL`, then `LANGFUSE_HOST`, default `https://cloud.langfuse.com`).
 * - LangSmith: `GET /api/v2/traces/{trace_id}/runs?project_id=` when `LANGSMITH_PROJECT_ID` is set, else the
 *   deprecated `POST /api/v1/runs/query` with `{ trace }` (`X-API-Key` from `LANGSMITH_API_KEY`, then
 *   `LANGCHAIN_API_KEY`; base `LANGSMITH_ENDPOINT`, default `https://api.smith.langchain.com`).
 * - Braintrust: `POST /btql` with a SQL query over `project_logs(BRAINTRUST_PROJECT_ID)` filtered by `root_span_id`
 *   (Bearer `BRAINTRUST_API_KEY`; base `BRAINTRUST_API_URL`, default `https://api.braintrust.dev`).
 */
import { ViewportEvalsError } from "../errors.js";
import { braintrustTraces } from "./braintrust.js";
import { type ImportedTrace, jsonDepth, MAX_IMPORT_DEPTH } from "./common.js";
import { langfuseTraces } from "./langfuse.js";
import { langsmithTraces } from "./langsmith.js";

export const VENDORS = ["langfuse", "langsmith", "braintrust"] as const;
export type Vendor = (typeof VENDORS)[number];

/** The subset of `fetch` the importers use. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; text(): Promise<string> }>;

type Env = Readonly<Record<string, string | undefined>>;

const failed = (message: string) => new ViewportEvalsError("evals.import_failed", message);

/** Ids go into URLs and a SQL string, so they are restricted to the characters real trace ids use. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const LANGFUSE_FIELDS = "core,basic,time,io,metadata,model,usage";
const LANGSMITH_SELECTS = [
  "ID",
  "NAME",
  "RUN_TYPE",
  "STATUS",
  "START_TIME",
  "END_TIME",
  "ERROR",
  "EXTRA",
  "METADATA",
  "INPUTS",
  "OUTPUTS",
  "PARENT_RUN_IDS",
  "TRACE_ID",
  "PROMPT_TOKENS",
  "COMPLETION_TOKENS",
  "TOTAL_COST",
  "PROMPT_TOKEN_DETAILS",
  "COMPLETION_TOKEN_DETAILS",
];
/** Langfuse pages are capped; a trace with more observations than this many pages is refused, not truncated. */
const MAX_PAGES = 100;

async function getJson(
  fetch: FetchLike,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<unknown> {
  let res: { status: number; text(): Promise<string> };
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw failed(`${init.method} ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  if (res.status >= 300) throw failed(`${init.method} ${url}: HTTP ${res.status}: ${text.slice(0, 200)}`);
  if (jsonDepth(text) > MAX_IMPORT_DEPTH)
    throw new ViewportEvalsError(
      "evals.import_invalid",
      `${init.method} ${url}: JSON nested deeper than ${MAX_IMPORT_DEPTH} levels`,
    );
  try {
    return JSON.parse(text);
  } catch {
    throw failed(`${init.method} ${url}: the response is not JSON`);
  }
}

const base = (v: string | undefined, fallback: string) => (v || fallback).replace(/\/+$/, "");

async function langfuse(id: string, env: Env, fetch: FetchLike): Promise<unknown> {
  if (!env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY)
    throw failed("langfuse: set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY");
  const root = base(env.LANGFUSE_BASE_URL || env.LANGFUSE_HOST, "https://cloud.langfuse.com");
  const auth = Buffer.from(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`).toString("base64");
  const data: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ traceId: id, fields: LANGFUSE_FIELDS, limit: "1000" });
    if (cursor) q.set("cursor", cursor);
    const body = (await getJson(fetch, `${root}/api/public/v2/observations?${q}`, {
      method: "GET",
      headers: { authorization: `Basic ${auth}`, accept: "application/json" },
    })) as { data?: unknown[]; meta?: { cursor?: string | null } };
    data.push(...(body.data ?? []));
    cursor = body.meta?.cursor ?? undefined;
    if (!cursor) return { data };
  }
  throw failed(`langfuse: trace ${id} has more than ${MAX_PAGES} pages of observations`);
}

async function langsmith(id: string, env: Env, fetch: FetchLike): Promise<unknown> {
  const key = env.LANGSMITH_API_KEY || env.LANGCHAIN_API_KEY;
  if (!key) throw failed("langsmith: set LANGSMITH_API_KEY");
  const root = base(env.LANGSMITH_ENDPOINT, "https://api.smith.langchain.com");
  const headers = { "x-api-key": key, accept: "application/json" };
  const project = env.LANGSMITH_PROJECT_ID;
  if (project) {
    const q = new URLSearchParams({ project_id: project });
    for (const s of LANGSMITH_SELECTS) q.append("selects", s);
    return getJson(fetch, `${root}/api/v2/traces/${encodeURIComponent(id)}/runs?${q}`, { method: "GET", headers });
  }
  return getJson(fetch, `${root}/api/v1/runs/query`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ trace: id }),
  });
}

async function braintrust(id: string, env: Env, fetch: FetchLike): Promise<unknown> {
  if (!env.BRAINTRUST_API_KEY) throw failed("braintrust: set BRAINTRUST_API_KEY");
  const project = env.BRAINTRUST_PROJECT_ID;
  if (!project || !ID.test(project)) throw failed("braintrust: set BRAINTRUST_PROJECT_ID to the project's id");
  const root = base(env.BRAINTRUST_API_URL, "https://api.braintrust.dev");
  return getJson(fetch, `${root}/btql`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.BRAINTRUST_API_KEY}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      query: `SELECT * FROM project_logs('${project}') WHERE root_span_id = '${id}'`,
      fmt: "json",
    }),
  });
}

const FETCHERS: Record<Vendor, (id: string, env: Env, fetch: FetchLike) => Promise<unknown>> = {
  langfuse,
  langsmith,
  braintrust,
};
const MAPPERS: Record<Vendor, (doc: unknown) => ImportedTrace[]> = {
  langfuse: langfuseTraces,
  langsmith: langsmithTraces,
  braintrust: braintrustTraces,
};

/** Fetch one trace from a platform and map it. */
export async function fetchTraces(
  vendor: Vendor,
  id: string,
  options: { env: Env; fetch: FetchLike },
): Promise<ImportedTrace[]> {
  if (!ID.test(id)) throw new ViewportEvalsError("evals.import_invalid", `${vendor}: "${id}" is not a trace id`);
  const doc = await FETCHERS[vendor](id, options.env, options.fetch);
  const traces = MAPPERS[vendor](doc).filter((t) => t.id === id);
  if (!traces.length) throw failed(`${vendor}: trace ${id} not found or has no observations`);
  return traces;
}
