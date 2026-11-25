# Score exporters: shared payload contract

The `langfuse`, `braintrust`, `langsmith` and `phoenix` reporters send identical HTTP requests from TypeScript and
Python. `*.golden.json` pins them: both test suites run each exporter on `report.json` with `run_id` = `run-1` and
`now` = `1767225600000` (2026-01-01T00:00:00.000Z) against a fake server (responses below), record every request,
and compare method, path, the listed headers, and the body **bytes** (core's stable JSON, no indent).

APIs (verified against each platform's published OpenAPI spec, 2026-11-25):

| Reporter | Requests | Auth | Env |
|---|---|---|---|
| `langfuse` | `POST /api/public/otel/v1/traces` (OTLP/HTTP JSON, one span per case), then `POST /api/public/scores` (array) | Basic `public:secret` | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` (or `LANGFUSE_HOST`), default `https://cloud.langfuse.com` |
| `braintrust` | `POST /v1/project`, `POST /v1/experiment`, `POST /v1/experiment/{id}/insert` | Bearer | `BRAINTRUST_API_KEY`, `BRAINTRUST_API_URL` (default `https://api.braintrust.dev`) |
| `langsmith` | `POST /api/v2/sessions?upsert=true`, `POST /api/v1/runs/batch`, `POST /api/v1/feedback` (one per score) | `x-api-key` | `LANGSMITH_API_KEY` (or `LANGCHAIN_API_KEY`), `LANGSMITH_ENDPOINT` (default `https://api.smith.langchain.com`), `LANGSMITH_PROJECT` (default `viewport-evals`) |
| `phoenix` | `POST /v1/projects/{project}/spans`, then `POST /v1/span_annotations?sync=false` | Bearer (when a key is set) | `PHOENIX_API_KEY`, `PHOENIX_BASE_URL` (or `PHOENIX_COLLECTOR_ENDPOINT`), default `http://localhost:6006`, `PHOENIX_PROJECT_NAME` (default `viewport-evals`) |

The `otel` reporter emits one span per case through the OpenTelemetry API (no HTTP, no-op without an SDK).

## What is exported

Every verdict except `skip`. Scores per verdict, in this order:

1. `viewport.passed`: boolean, 1 when the status is `pass` or `xfail`, else 0. Comment: the headline (the reporters'
   one-line reason), or the status when there is none.
2. `viewport.pass_rate`: numeric, `passes / total`, only when the verdict has runs.
3. One per assertion name, in first-seen order across runs: numeric, the fraction of runs where it passed.
   Comment: the message of the first failing run, else of the first run.
4. `<assertion name>:score`, right after its assertion, when any run's assertion has a `score`: the mean of the
   scores given.

Ids are derived, never random, so a re-export overwrites instead of duplicating:
`hex(key)` = lowercase SHA-256 hex of the UTF-8 key; trace id = `hex(run_id + "/" + case_id)[0:32]`; span id =
`hex(run_id + "/" + case_id + "/span")[0:16]`; uuid(key) = 32 hex chars `h = hex(key)[0:32]` laid out
`h[0:8]-h[8:12]-8h[13:16]-Vh[17:20]-h[20:32]` where `V` = `"89ab"[int(h[16], 16) & 3]` (a version 8 UUID).
Case uuid key: `run_id + "/" + case_id`; score uuid key: `run_id + "/" + case_id + "/" + score name`.

Times: a case starts at `now` and ends at `now + duration_ms`. Input and output come from the first run's
trajectory (`null` when absent); the error is the verdict's `error.message`, else the first run's
`trajectory.error.message`.

Batching: 100 items per request. Retries: 3 attempts on network errors, 408, 429 and 5xx, waiting 500 ms then
1000 ms. A failed export prints one line on the reporter's output and never fails the run, unless `strict`
(`--strict-export`), which raises `evals.export_failed`.

## Fake server responses

`POST /v1/project` returns `{"id": "proj-1"}`, `POST /v1/experiment` returns `{"id": "exp-1"}`,
`POST /api/v2/sessions` returns `{"id": "00000000-0000-8000-8000-000000000001"}`; everything else `{}` with 200.
