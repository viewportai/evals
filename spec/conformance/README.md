# Viewport Evals conformance vectors

Both implementations (TypeScript in `ts/`, Python in `python/`) must produce **byte-identical normalized
output** for every vector here. `make conformance` runs both and diffs them against `expected` and against each
other.

## Files

| Dir | What a vector pins |
|---|---|
| `verdicts/` | evaluation: a case plus trajectories -> the verdict, including every assertion's name, order, `passed`, `message`, `expected`, `actual`, `score` |
| `runner/` | modes, thresholds, retries, early stop, staleness, skip and xfail, using a scripted agent |
| `load/valid/` | a case file that loads -> the normalized cases (defaults merged, ids filled) |
| `load/invalid/` | a case file that fails -> the SpecIssues (`code`, `path`, `line`, `column`) |
| `fixtures/` | read then write a fixture with stable JSON: output must equal input byte for byte |
| `capture/<adapter>/` | a scripted model run through an adapter -> the normalized trajectory |

## Verdict vector format

```yaml
description: what this file covers
prices: { test-model: { input: 1, output: 5 } }   # optional, merged over the bundled table
trajectories: [ ... ]                              # optional default for every vector in the file
vectors:
  - name: called passes in any order               # unique within the file
    expect: { tools: [hold, search] }              # shorthand for case { id: v, input: x, expect }
    # case: { ... }                                # or a full case document
    # trajectories: [ ... ]                        # override (one per run)
    # judge: [ { passed: true, score: 0.8 } ]      # scripted judge verdicts, consumed in order
    expected: { ... }                              # the normalized verdict
```

`expected` is the verdict JSON (`evals/verdict/v1`) without `duration_ms`, `file` and `mode`. A vector whose
`expected` is missing is **pending**: `node scripts/conformance.mjs --fill` writes it from the TypeScript
implementation for human review. CI fails on pending vectors.

Built-in conformance plugins (registered only by the conformance harness):

| Name | Behavior |
|---|---|
| `conformance/pass` | passes, message `passed` |
| `conformance/fail` | fails, message `failed` |
| `conformance/throw` | throws an error with message `kaput` |
| `conformance/options` | passes when `options.pass` is true; message is `options.message` |
