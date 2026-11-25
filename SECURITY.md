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
