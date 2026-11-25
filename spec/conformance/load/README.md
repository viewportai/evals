# Load vectors

Each `valid/<name>.yaml` is a case file; its sibling `valid/<name>.expected.json` holds the normalized cases
(defaults merged, ids filled from the file stem). Each `invalid/<name>.yaml` has `invalid/<name>.expected.json`
holding the SpecIssues `{ code, path, line, column, message }`. Pending expected files are filled by
`node scripts/conformance.mjs --fill` and reviewed.
