"""Load case files by glob (default ``evals/**/*.yaml``). Every file is read and validated before anything runs;
all issues across all files are reported together, and ids must be unique across the invocation."""

from __future__ import annotations

import os
import re
import warnings
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, cast

from viewportai.core import SpecError, SpecIssue
from viewportai.core.yaml import load_yaml

from .._errors import CaseLoadError
from .._paths import posix_relative, to_posix
from .._util import did_you_mean
from .load import LoadedCase, check_unique_ids, parse_case_file

if TYPE_CHECKING:
    from collections.abc import Sequence

DEFAULT_CASES = "evals/**/*.yaml"
_IGNORED_PARTS = ("node_modules", "__fixtures__")


CASE_SCHEMA_MARK = "/schemas/evals/case/"
"""What a ``$schema`` URL contains when it names the case schema (``https://getviewport.com/schemas/evals/case/v1.json``)."""
_CASE_KEY = re.compile(r"^(input|cases)[ \t]*:", re.MULTILINE)
_CASE_SCHEMA_LINE = re.compile(r"^[\"']?\$schema[\"']?[ \t]*:.*/schemas/evals/case/", re.MULTILINE)


class CaseFileWarning(UserWarning):
    """A YAML file under the case globs that is not a case file but looks like a mistyped one: skipped, not loaded."""


def _top_level(text: str) -> Mapping[str, object] | None:
    """The document's top-level mapping, ``None`` when it is not one, or ``SpecError`` when it does not parse."""
    doc: object = load_yaml(text).value
    return cast("Mapping[str, object]", doc) if isinstance(doc, Mapping) else None


def is_case_document(text: str) -> bool:
    """Whether YAML text is a Viewport case file: its ``$schema`` names the case schema, or it has the shape of one (a
    top-level ``input``, which ``id`` plus ``input`` also has, or a suite's ``cases``). Other YAML (another tool's
    config, a different case format) is not. Text that does not parse is judged by its top-level keys, so a broken
    case file still reports its error."""
    try:
        d = _top_level(text)
    except SpecError:
        return bool(_CASE_KEY.search(text) or _CASE_SCHEMA_LINE.search(text))
    if d is None:
        return False
    schema = d.get("$schema")
    return (isinstance(schema, str) and CASE_SCHEMA_MARK in schema) or "input" in d or "cases" in d


def not_a_case_hint(text: str) -> str | None:
    """Why a YAML file that is not a case file looks like a mistyped one (``inputs``, ``case``, or ``expect`` without
    ``input``), or ``None`` when it is plainly something else. Same text as TypeScript's ``notACaseHint``."""
    try:
        d = _top_level(text)
    except SpecError:
        return None
    if d is None or is_case_document(text):
        return None
    for key in d:
        near = did_you_mean(key, ("input", "cases"))
        if near is not None:
            return f'it has "{key}"; did you mean "{near}"?'
    if "expect" in d:
        return "it has expect but no input or cases"
    return None


def case_documents(files: Sequence[tuple[str, str]], explicit: frozenset[str] = frozenset()) -> list[tuple[str, str]]:
    """The ``(file, text)`` pairs that are case files. A file named in ``explicit`` (given by path, not matched by a
    glob) is always kept, so its errors are reported. A skipped file that looks like a mistyped case warns
    (``CaseFileWarning``)."""
    out: list[tuple[str, str]] = []
    for file, text in files:
        if file in explicit or is_case_document(text):
            out.append((file, text))
            continue
        hint = not_a_case_hint(text)
        if hint is not None:
            warnings.warn(f"{file}: skipped: not a case file? ({hint})", CaseFileWarning, stacklevel=3)
    return out


_GLOB = re.compile(r"[*?\[{]")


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
    """Find, read and validate case files. Files are sorted, so case order is stable. YAML matched by a glob that is
    not a case file (another tool's config) is skipped; a file given by path always loads."""
    base = Path(cwd or Path.cwd()).resolve()
    patterns = [] if globs is None else [globs] if isinstance(globs, str) else list(globs)
    explicit = frozenset(_display((base / p).resolve()) for p in patterns if not _GLOB.search(p))
    found = [(_display(p), p.read_text(encoding="utf-8")) for p in find_case_files(globs, cwd=cwd)]
    return _parse_all(case_documents(found, explicit))
