"""Paths at the boundary. Every path that is stored (fixtures, results, verdicts), compared, printed or used as an id
is POSIX (``/`` separators), so the same run writes the same bytes on Windows, macOS and Linux, in both languages.
Filesystem access keeps using ``os.path`` and ``pathlib``; these helpers only convert at the edges.

Each helper takes the path flavor as its last argument (``os.path`` by default; ``ntpath`` or ``posixpath``) so tests
can feed Windows inputs on any OS. On POSIX a backslash is a legal file name character, so it is only a separator
under ``ntpath``.
"""

from __future__ import annotations

import errno
import os
import time
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from types import ModuleType

_BUSY = {errno.EACCES, errno.EBUSY, errno.EPERM}


def to_posix(p: str | os.PathLike[str], flavor: ModuleType = os.path) -> str:
    r"""``p`` with ``/`` separators: ``C:\a\b`` -> ``C:/a/b`` under ``ntpath``, unchanged under POSIX."""
    s = os.fspath(p)
    return s.replace("\\", "/") if flavor.sep == "\\" else s


def posix_relative(start: str | os.PathLike[str], path: str | os.PathLike[str], flavor: ModuleType = os.path) -> str:
    """``path`` relative to ``start``, POSIX. Empty when they are the same; absolute when on another drive."""
    try:
        rel: str = flavor.relpath(path, start)
    except ValueError:  # another drive on Windows
        return to_posix(flavor.abspath(path), flavor)
    return "" if rel == flavor.curdir else to_posix(rel, flavor)


def show_path(
    p: str | os.PathLike[str], cwd: str | os.PathLike[str] | None = None, flavor: ModuleType = os.path
) -> str:
    """How a path is shown to people: relative to ``cwd`` when given, POSIX, ``.`` for ``cwd`` itself. A relative
    ``p`` is relative to the process working directory, as for any file API."""
    if cwd is None:
        return to_posix(p, flavor)
    return posix_relative(cwd, p, flavor) or "."


def is_within(parent: str | os.PathLike[str], child: str | os.PathLike[str], flavor: ModuleType = os.path) -> bool:
    """True when ``child`` is ``parent`` or inside it. Separators, ``..``, trailing slashes and (under ``ntpath``)
    drive letter and case differences are handled; never a raw string prefix test."""
    try:
        rel: str = flavor.relpath(child, parent)
    except ValueError:  # another drive on Windows
        return False
    return rel == flavor.curdir or (
        not flavor.isabs(rel) and rel != flavor.pardir and not rel.startswith(flavor.pardir + flavor.sep)
    )


def same_path(a: str | os.PathLike[str], b: str | os.PathLike[str], flavor: ModuleType = os.path) -> bool:
    """True when ``a`` and ``b`` name the same location (case-insensitive under ``ntpath``)."""
    return bool(flavor.normcase(flavor.abspath(a)) == flavor.normcase(flavor.abspath(b)))


def replace_with_retry(src: str | os.PathLike[str], dst: str | os.PathLike[str], attempts: int = 10) -> None:
    """``os.replace``, retried while Windows reports the target busy (an antivirus scan, an indexer or a reader
    holding it open). POSIX rename over an existing file is atomic and never raises these, so it costs nothing there.
    """
    for i in range(1, attempts + 1):
        try:
            os.replace(src, dst)
            return
        except OSError as err:
            if i >= attempts or (not isinstance(err, PermissionError) and err.errno not in _BUSY):
                raise
            time.sleep(min(0.01 * 2**i, 0.5))
