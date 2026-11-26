"""Online trace fetch, keys from each platform's standard environment variables. Same endpoints, auth and fallbacks
as ts/src/import/fetch.ts (verified against the public APIs on 2026-11-25)."""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote, urlencode

import httpx

from .._errors import ViewportEvalsError
from ._braintrust import braintrust_traces
from ._common import MAX_IMPORT_DEPTH, arr, json_depth, obj, str_
from ._langfuse import langfuse_traces
from ._langsmith import langsmith_traces

if TYPE_CHECKING:
    from ._common import ImportedTrace

Vendor = Literal["langfuse", "langsmith", "braintrust"]
VENDORS: tuple[Vendor, ...] = ("langfuse", "langsmith", "braintrust")
Env = Mapping[str, str | None]

_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")
_LANGFUSE_FIELDS = "core,basic,time,io,metadata,model,usage"
_LANGSMITH_SELECTS = (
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
)
_MAX_PAGES = 100


def _failed(message: str) -> ViewportEvalsError:
    return ViewportEvalsError("evals.import_failed", message)


def _get_json(client: httpx.Client, method: str, url: str, headers: dict[str, str], body: str | None = None) -> Any:
    try:
        res = client.request(method, url, headers=headers, content=body)
    except httpx.HTTPError as err:
        raise _failed(f"{method} {url}: {err}") from err
    if res.status_code >= 300:
        raise _failed(f"{method} {url}: HTTP {res.status_code}: {res.text[:200]}")
    if json_depth(res.text) > MAX_IMPORT_DEPTH:
        raise ViewportEvalsError(
            "evals.import_invalid", f"{method} {url}: JSON nested deeper than {MAX_IMPORT_DEPTH} levels"
        )
    try:
        return json.loads(res.text)
    except ValueError as err:
        raise _failed(f"{method} {url}: the response is not JSON") from err


def _base(v: str | None, fallback: str) -> str:
    return (v or fallback).rstrip("/")


def _langfuse(trace_id: str, env: Env, client: httpx.Client) -> object:
    public, secret = env.get("LANGFUSE_PUBLIC_KEY"), env.get("LANGFUSE_SECRET_KEY")
    if not public or not secret:
        raise _failed("langfuse: set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY")
    root = _base(env.get("LANGFUSE_BASE_URL") or env.get("LANGFUSE_HOST"), "https://cloud.langfuse.com")
    auth = base64.b64encode(f"{public}:{secret}".encode()).decode()
    data: list[Any] = []
    cursor: str | None = None
    for _ in range(_MAX_PAGES):
        q = {"traceId": trace_id, "fields": _LANGFUSE_FIELDS, "limit": "1000"}
        if cursor:
            q["cursor"] = cursor
        body = _get_json(
            client,
            "GET",
            f"{root}/api/public/v2/observations?{urlencode(q)}",
            {"authorization": f"Basic {auth}", "accept": "application/json"},
        )
        page = obj(body)
        data.extend(arr(page.get("data")))
        cursor = str_(obj(page.get("meta")).get("cursor"))
        if not cursor:
            return {"data": data}
    raise _failed(f"langfuse: trace {trace_id} has more than {_MAX_PAGES} pages of observations")


def _langsmith(trace_id: str, env: Env, client: httpx.Client) -> object:
    key = env.get("LANGSMITH_API_KEY") or env.get("LANGCHAIN_API_KEY")
    if not key:
        raise _failed("langsmith: set LANGSMITH_API_KEY")
    root = _base(env.get("LANGSMITH_ENDPOINT"), "https://api.smith.langchain.com")
    headers = {"x-api-key": key, "accept": "application/json"}
    project = env.get("LANGSMITH_PROJECT_ID")
    if project:
        q = urlencode([("project_id", project), *(("selects", s) for s in _LANGSMITH_SELECTS)])
        return _get_json(client, "GET", f"{root}/api/v2/traces/{quote(trace_id, safe='')}/runs?{q}", headers)
    return _get_json(
        client,
        "POST",
        f"{root}/api/v1/runs/query",
        {**headers, "content-type": "application/json"},
        json.dumps({"trace": trace_id}, separators=(",", ":")),
    )


def _braintrust(trace_id: str, env: Env, client: httpx.Client) -> object:
    key = env.get("BRAINTRUST_API_KEY")
    if not key:
        raise _failed("braintrust: set BRAINTRUST_API_KEY")
    project = env.get("BRAINTRUST_PROJECT_ID")
    if not project or not _ID.match(project):
        raise _failed("braintrust: set BRAINTRUST_PROJECT_ID to the project's id")
    root = _base(env.get("BRAINTRUST_API_URL"), "https://api.braintrust.dev")
    # Both ids passed _ID (letters, digits, . _ : -), so neither can close the quoted literal.
    query = f"SELECT * FROM project_logs('{project}') WHERE root_span_id = '{trace_id}'"  # noqa: S608
    return _get_json(
        client,
        "POST",
        f"{root}/btql",
        {"authorization": f"Bearer {key}", "content-type": "application/json", "accept": "application/json"},
        json.dumps({"query": query, "fmt": "json"}, separators=(",", ":")),
    )


_FETCHERS: dict[Vendor, Callable[[str, Env, httpx.Client], object]] = {
    "langfuse": _langfuse,
    "langsmith": _langsmith,
    "braintrust": _braintrust,
}
_MAPPERS: dict[Vendor, Callable[[object], list[ImportedTrace]]] = {
    "langfuse": langfuse_traces,
    "langsmith": langsmith_traces,
    "braintrust": braintrust_traces,
}


def fetch_traces(vendor: Vendor, trace_id: str, *, env: Env, client: httpx.Client) -> list[ImportedTrace]:
    """Fetch one trace from a platform and map it."""
    if not _ID.match(trace_id):
        raise ViewportEvalsError("evals.import_invalid", f'{vendor}: "{trace_id}" is not a trace id')
    doc = _FETCHERS[vendor](trace_id, env, client)
    traces = [t for t in _MAPPERS[vendor](doc) if t.get("id") == trace_id]
    if not traces:
        raise _failed(f"{vendor}: trace {trace_id} not found or has no observations")
    return traces
