# @viewportai/evals-viewer

The Viewport Evals results viewer. One viewer, two hosts: the standalone `viewport-evals ui` and Viewport Console at
`/evals`. It reads a results directory as static files (`evals/*/v1`, spec/schemas/evals) and shows runs, cases,
a timeline of every attempt, world diffs, invariants, replay diffs and assertions.

Two outputs:

- **A React 19 component library** (`dist/index.js`, ESM, typed). It ships no CSS and has no router.
- **A prebuilt static app** (`dist/app/`) with its own CSS, the Viewport tokens and self-hosted Inter and
  JetBrains Mono. It needs no Node at runtime and no CDN.

## Install

```sh
npm install @viewportai/evals-viewer    # or: pnpm add @viewportai/evals-viewer
```

Needs React 19 for the component library. Most people never install it directly: `@viewportai/evals` ships the static
app for `viewport-evals ui`.

## Embed it (Console)

```tsx
import { EvalsViewer } from "@viewportai/evals-viewer";

// `location`, `navigate` and `HostLink` come from the host's router:
//   location: the current path plus query ("/evals/src_1/runs/evr_...?status=failing")
//   navigate: (href: string) => void
//   HostLink: ({ href, ...anchorProps }) => an anchor that routes client-side
<EvalsViewer
  baseUrl={`/api/v1/sources/${sourceId}/files/`}
  basePath={`/evals/${sourceId}`}
  location={location}
  navigate={navigate}
  link={HostLink}
  chrome="embedded"
  upgradeHint="Update Console to read them."
/>;
```

Theme comes from the Viewport CSS variables; the host sets `.dark` on an ancestor. The library ships no CSS, so add
the package to the host's Tailwind content, using the Viewport preset:

```js
// tailwind.config.js
import preset from "./src/ui/tailwind-preset.js"; // the Viewport preset (landing src/ui)
export default {
  presets: [preset],
  content: ["./src/**/*.{ts,tsx}", "./node_modules/@viewportai/evals-viewer/dist/**/*.js"],
};
```

| Prop                    |                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `baseUrl`               | URL of the results directory: the one holding `index.json` and one dir per run                                                       |
| `basePath`              | Where the viewer's routes start (`/evals/src_1`)                                                                                     |
| `link`, `navigate`      | The host's link component and navigation. Default: an anchor plus `history.pushState`                                                |
| `location`              | Current path and query. Default: `window.location`, kept in sync on `popstate`                                                       |
| `fetch`                 | For auth headers or tests. Default: `globalThis.fetch`                                                                               |
| `chrome`                | `full` (default) shows the page header; `embedded` leaves the title and breadcrumbs to the host, keeping metadata, attempts and tabs |
| `upgradeHint`, `pollMs` | Text for the "newer version" state; poll interval (2000 by contract)                                                                 |

Routes under `basePath`: `/` (runs, `?page=index-<k>.json`), `/runs/<run>` (`?status=failing|passing&tag=`),
`/runs/<run>/cases/<case>` (`?attempt=<n>&tab=timeline|world|invariants|diff|assertions&event=<position>`).

### The pieces

`RunList`, `RunDetail`, `CaseTimeline`, `WorldDiff`, `InvariantResults`, `TrajectoryDiff` and `Assertions` take
plain data and render without fetching. `CaseTimeline` takes a `Trajectory` value, so Console renders live daemon
sessions and stored runs with it:

```tsx
<CaseTimeline trajectory={trajectory} live />;
```

It nests events by `parent_id`, puts `world_change` events under their tool call, pins invariant violations to
their events by position, collapses `suspend`/`resume` waits (by `wait_id`) into gaps with active and elapsed time (naming who decided from the approval event that ended the wait),
draws episode bands by `episode_id`, drops repeated event ids, renders unknown event types as generic rows, and
shows virtual time with a wall-time toggle when `viewport.evals.clock` is `simulated`. Truncated events
(`truncated: true`, `truncated_digests` by dotted path) get a "Truncated" chip with the sha256 at each field and
are never shown as complete.

Data helpers for hosts: `TrajectoryReader` (JSONL with HTTP Range resume), `parseTrajectoryJsonl`, `buildTimeline`,
`loadJson`, `useDoc`, `useTrajectory`, `checkSchema`.

## Serve the static app (`viewport-evals ui`)

`dist/app/index.html` loads its assets from `/_viewer/`. Serve:

| Path          | Serves                                                         |
| ------------- | -------------------------------------------------------------- |
| `/_viewer/*`  | `dist/app/*` (assets are content-hashed: cache them immutably) |
| `/results/*`  | the results directory, read-only, by the rules below           |
| anything else | `dist/app/index.html` (deep links)                             |

Results rules (the results directory contract, DESIGN.md 20.7): GET and HEAD only; `*.json` and `*.jsonl` only; no dotfiles; `realpath` must
stay inside the dir; `application/json` or `application/x-ndjson`; `X-Content-Type-Options: nosniff`; `Range`
with 206 and 416. `scripts/handler.mjs` is a stdlib reference implementation and `scripts/serve.mjs` the whole
server (127.0.0.1, Host-header check, CSP `default-src 'none'; script-src 'self'; style-src 'self'; ...`).

The app reads `<meta name="viewport-evals-base-url">` (default `/results/`) and `<meta name="viewport-evals-base-path">`
(default `/`) from `index.html`; a server may rewrite them.

## Develop

```sh
pnpm build            # tsup library + vite app
pnpm serve -- --live  # bundle + fixtures/results at http://127.0.0.1:7073, the running case grows
pnpm dev              # vite dev server with the same /results/ handler
pnpm test             # vitest + Testing Library
pnpm fixtures         # regenerate fixtures/results from fixtures/generate.ts
pnpm screenshots      # needs PLAYWRIGHT_CORE=<an existing playwright-core dir> and a running server
```

`fixtures/results/` is a generated results directory: a passing replay run with a three-episode booking case on the
simulated clock, a failing run (invariant violation, world diff, replay diff, truncated and hidden-character
events), a running run, an older index page and a run written by a newer viewport-evals. `fixtures/writer-sample/`
is real output from the evals writer, kept byte-identical. Both validate against spec/schemas/evals in the tests.
