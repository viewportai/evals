"""File primitives for the results directory.

- ``write_atomic``: a dotfile temp in the same directory, then ``os.replace``, so readers never see a partial file
  and servers (which refuse dotfiles) never serve the temp. On Windows a replace over a file someone holds open (a
  reader, an antivirus scan) fails with ``PermissionError`` for a moment, so it is retried briefly.
- ``with_lock``: an exclusive lock file created with ``O_EXCL``, the same file TypeScript takes the same way, so a
  TypeScript run and a Python run never lose each other's index updates. A lock older than ``stale_s`` belongs to a
  process that died mid-update and is broken.
"""

from __future__ import annotations

import contextlib
import json
import os
import random
import secrets
import socket
import time
from typing import TYPE_CHECKING, TypeVar

from viewportai.core import ViewportError

from .._paths import replace_with_retry

if TYPE_CHECKING:
    from collections.abc import Callable

T = TypeVar("T")


def write_atomic(path: str, text: str) -> None:
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    tmp = os.path.join(folder, f".{os.path.basename(path)}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        replace_with_retry(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def with_lock(folder: str, name: str, fn: Callable[[], T], *, timeout_s: float = 10.0, stale_s: float = 30.0) -> T:
    """Run ``fn`` while holding ``<folder>/<name>`` exclusively. Raises ``evals.results_locked`` after ``timeout_s``."""
    path = os.path.join(folder, name)
    os.makedirs(folder, exist_ok=True)
    started = time.perf_counter()
    wait = 0.002
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            break
        except (FileExistsError, PermissionError) as err:
            # Windows raises PermissionError, not FileExistsError, while a released lock file is still being deleted.
            if isinstance(err, PermissionError) and os.name != "nt":
                raise
            try:
                if time.time() - os.stat(path).st_mtime > stale_s:
                    os.unlink(path)
                    continue
            except FileNotFoundError:
                continue  # released between our open and stat
            if time.perf_counter() - started > timeout_s:
                raise ViewportError("evals.results_locked", f"{path} is held by another process; try again") from None
            time.sleep(wait + random.random() * wait)  # noqa: S311 - jitter, not security
            wait = min(wait * 2, 0.05)
    try:
        try:
            os.write(fd, (json.dumps({"pid": os.getpid(), "host": socket.gethostname()}) + "\n").encode())
        finally:
            os.close(fd)
        return fn()
    finally:
        with contextlib.suppress(OSError):
            os.unlink(path)
