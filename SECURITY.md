# Security policy

Please report vulnerabilities privately through GitHub security advisories on `viewportai/evals`, not in public
issues. We aim to acknowledge reports within three working days.

In scope: secrets leaking into recorded fixtures (redaction bypasses), replay sending traffic to a real provider when
the mode says it must not, path traversal through fixture or case paths, code execution from case files (YAML is
loaded safely and case files never run code), and denial of service through crafted YAML, regexes or fixtures.
