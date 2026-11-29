# Security policy

`@viewportai/evals` (npm) and `viewport-evals` (PyPI) record and replay model traffic, load case files and write
fixtures and results. We treat secret leaks into fixtures, replay reaching a real provider when the mode forbids it,
path traversal, and code execution from case, fixture or results files as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/evals](https://github.com/viewportai/evals/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release.

## Scope

In scope: both packages: fixture redaction, the replay interceptors and proxy, case, fixture and results file
handling, the CLI and `viewport-evals ui`, and denial of service through crafted YAML, regexes or fixtures. Out of
scope by design: what your own agent code or tools do when a test runs them for real (`live` and `record` modes).

## Known limits in 0.1.0

These are by design or not yet covered. They are documented so you can plan around them; reports that show one of
them reaching further than described are in scope.

- **Replay egress enforcement is not a sandbox.** Strict replay refuses connections from in-process transports
  (`fetch`, undici, `node:http`, `node:https`, `net` and `tls` sockets in Node; `httpx` and the socket layer under
  `requests`, `urllib3`, `aiohttp` and `boto3` in Python), from Node worker threads, and from child processes that
  honor proxy variables. It does not stop `os.system` or the `os.exec*` / `os.spawn*` family, `curl --noproxy '*'`,
  a shell or program that clears the proxy variables, a non-Node child that opens raw sockets, a Node child started
  from a Python harness or with `NODE_OPTIONS` cleared, workers created before the scope opened, or processes the
  agent does not start. In Python it also does not stop UDP and other datagram sends, the raw `_socket` module,
  C-extension sockets that bypass Python's `socket` module (libpq through psycopg, grpcio), or connections made on a
  uvloop event loop. DNS lookups resolve. Counting a child's refusals is best effort. Keep provider keys out of the
  job's environment so nothing can authenticate even if it gets out.
- **CI detection is a heuristic.** CI means `CI` set to anything but `false` or `0`, or a known CI system's own
  variable (Jenkins, Azure Pipelines, AWS CodeBuild, TeamCity, Buildkite and others listed in the CI guide). A CI
  system that sets none of them runs as a laptop would, where `auto` records a missing fixture live. Pass
  `--mode replay` in pull request jobs.
- **Masking is pattern-based.** Request headers are never stored. In every mode, the credential shapes listed in the
  redaction docs are masked in stored exchange bodies, fixture trajectories, the results directory (`report.json`,
  `verdict.json`, attempt trajectories, world and invariants files), every reporter's output and every exporter
  payload, and `replay.redact_trajectory` runs on each of those trajectories; assertions read the masked values.
  A streamed response is checked per content block, with its deltas joined, so a credential split across deltas is
  masked too.
  `import` also replaces values under credential-like keys: a key split on `-`, `_`, spaces and camelCase with a
  segment `secret`, `password`, `passwd`, `pwd`, `token`, `credential(s)`, `cookie`, `authorization` or `auth`, or
  containing `api_key`, `private_key`, `client_secret`, `access_key` or `secret_key` (`author` and `session_id` stay
  readable). A secret in any other shape is stored as it is unless `replay.redact` or `replay.redact_trajectory` removes it. Binary bodies are stored as base64 and are
  not masked. Obvious placeholders (`YOUR`, `EXAMPLE`, `example`, `xxxx` in a Stripe key, webhook secret or AWS
  secret) stay readable by design.
- **`writeOnly` arguments are masked in trajectories, not in exchanges.** Core records an argument the tool's
  schema marks `writeOnly: true` as `[redacted hmac:...]` in every `tool_call` event, so fixture trajectories,
  results, reporters and exporters never hold it. The fixture's `exchanges` store the model traffic itself, and the
  tool schemas are not applied there: a secret value the model writes into `tool_use.input` or
  `tool_calls[].function.arguments`, or a later request repeats in its messages, is stored as sent unless it has a
  credential shape or `replay.redact` removes it. Masking it there would change the match key and feed the marker
  back to the agent on replay, so a replayed run would no longer be the recorded one. Keep real secrets out of
  model-visible tool arguments, or redact them with `replay.redact`.
- **LLM judges can be influenced by the content they grade.** The default prompt fences the value in a per-call
  random `<value-NONCE>` tag, marks it as data, neutralizes closing tags inside it, and only the last JSON object of
  the answer counts. That raises the bar; it does not make a model immune to text written to persuade it. Use
  deterministic checks (tools, arguments, invariants, budgets, `regex`, `jsonpath`) for release gates, and judges for
  what only a model can grade.
- **Masked tool arguments match as wildcards.** An argument the tool's schema marks `writeOnly: true` is recorded as
  `[redacted hmac:...]`, and in `replay: { tools: recorded }` a recorded marker matches any live value at that
  position. Two calls that differ only in a secret argument are served the same recorded result.
- **File writes stay inside the project only through directories.** The fixture store, `import` and the results
  directory (`results_dir`, default `.viewport/evals/runs`) refuse a path inside the project whose directory resolves
  outside it (a symlinked directory, such as a committed `.viewport -> ~`); the run continues without results and
  warns once. A path you point outside the
  project yourself is written as given. `run --accept` and `migrate` rewrite the case files your globs select in
  place, so a case file that is itself a symlink is written through to its target.
