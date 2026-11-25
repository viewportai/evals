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
