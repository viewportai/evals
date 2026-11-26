"""Load case files by glob (default ``evals/**/*.yaml``). Every file is read and validated before anything runs;
all issues across all files are reported together, and ids must be unique across the invocation."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING

from viewportai.core import SpecError, SpecIssue

from .._errors import CaseLoadError
from .._paths import posix_relative, to_posix
from .load import LoadedCase, check_unique_ids, parse_case_file

if TYPE_CHECKING:
    from collections.abc import Sequence

DEFAULT_CASES = "evals/**/*.yaml"
_IGNORED_PARTS = ("node_modules", "__fixtures__")


def _parse_all(files: Sequence[tuple[str, str]]) -> list[LoadedCase]:
    out: list[LoadedCase] = []
    issues: list[SpecIssue] = []
    for file, text in files:
        try:
            out.extend(parse_case_file(text, file))
        except SpecError as err:
            issues.extend(i if i.file is not None else replace(i, file=file) for i in err.issues)
    if issues:
        raise CaseLoadError(issues, code="evals.case_invalid", subject="cases")
    check_unique_ids(out)
    return out


def _glob(pattern: str, cwd: Path) -> list[Path]:
    if Path(pattern).is_absolute():
        root, rel = Path(pattern).anchor, str(Path(pattern).relative_to(Path(pattern).anchor))
        return list(Path(root).glob(rel))
    return list(cwd.glob(pattern))


def find_case_files(
    globs: str | Sequence[str] | None = None, *, cwd: str | os.PathLike[str] | None = None
) -> list[Path]:
    base = Path(cwd or Path.cwd()).resolve()
    patterns = [DEFAULT_CASES] if globs is None else [globs] if isinstance(globs, str) else list(globs)
    found: set[Path] = set()
    for p in patterns:
        for path in _glob(p, base):
            if (
                path.is_file()
                and not any(part in _IGNORED_PARTS for part in path.parts)
                and not path.name.endswith(".expected.yaml")
            ):
                found.add(path.resolve())
    # Sorted as POSIX strings, as TypeScript sorts them: WindowsPath ordering is case-insensitive and by parts.
    return sorted(found, key=lambda p: p.as_posix())


def _display(path: Path) -> str:
    """A loaded file's ``file``: relative to the working directory, POSIX (it is printed and stored in verdicts)."""
    return posix_relative(os.getcwd(), path) or to_posix(path)


def load_cases(
    globs: str | Sequence[str] | None = None, *, cwd: str | os.PathLike[str] | None = None
) -> list[LoadedCase]:
    """Find, read and validate case files. Files are sorted, so case order is stable."""
    return _parse_all([(_display(p), p.read_text(encoding="utf-8")) for p in find_case_files(globs, cwd=cwd)])
