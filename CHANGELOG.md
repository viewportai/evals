# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and both packages follow semantic versioning in lockstep.

## [Unreleased]

### Added

- Python package `viewport-evals`: pytest plugin (YAML cases as tests, `trajectory` fixture), `trace()`, native
  runner and the `viewport-evals` CLI.
- Model-boundary record and replay: agent code runs, model responses come from fixtures.
- Case spec v1 (`evals/case/v1`), fixture, verdict and report schemas, message catalog, cross-language conformance.

### Changed

- Rebuilt on `@viewportai/core`: trajectory v1, the shared Matcher, errors and the ambient sink.
- Case format: `tool_name`, `which`, ErrorExpect, `min_passes`, `use`. `viewport-evals migrate` upgrades old files.

### Fixed

- Windows: every path that is stored, compared, printed or used as a key (fixture paths, case `file`, results,
  CLI output) is POSIX, so fixtures, verdicts and results are byte-identical across OSes and both languages. Case
  files and imported directories sort by POSIX path in both languages.
- Windows: fixture and results writes retry a rename over a file that is briefly held open; the results lock
  tolerates a lock file still being deleted.
- Windows (Python): `viewport-evals ui` takes its port exclusively, so a busy port fails fast instead of hanging;
  strict replay also guards asyncio's proactor connect.
