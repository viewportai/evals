"""``viewport-evals results reindex [dir]`` and ``viewport-evals ui [dir]``: same flags, output and exit codes as the
TypeScript CLI."""

from __future__ import annotations

import argparse
import os
import threading
import webbrowser
from typing import TYPE_CHECKING, NoReturn

from .._paths import show_path
from ._indexes import reindex
from ._server import DEFAULT_UI_PORT, ResultsServer

if TYPE_CHECKING:
    from collections.abc import Sequence

    from ..cli import CliIo

RESULTS_HELP = """Usage: viewport-evals results reindex [dir] [--config <path>]

Rebuild the run, case and attempt indexes of a results directory from its run dirs (default: the config's
results_dir, .viewport/evals/runs). Safe while other runs write: the runs index is rewritten under its lock.
"""

UI_HELP = f"""Usage: viewport-evals ui [dir] [options]

Serve a results directory (default: the config's results_dir, .viewport/evals/runs) to the viewer at
http://127.0.0.1:{DEFAULT_UI_PORT}/. Read-only and reachable from this machine only. Runs until ctrl+c.

Options:
  --port <n>        port (default {DEFAULT_UI_PORT}; 0 picks a free one)
  --open            open the viewer in the browser
  --bundle <dir>    serve this viewer build: its index.html for every route, its files under /_viewer/
                    (default: the viewer shipped in this package)
  --config <path>   pyproject.toml with [tool.viewport.evals]
"""


class UsageError(Exception):
    """Raised as the CLI's own UsageError by ``cli.py`` (kept local to avoid an import cycle)."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


NO_BUNDLE_HINT = (
    "viewport-evals ui: no viewer bundle in this install (a source checkout or a git install that skipped"
    " the build), so it serves a plain run list.\n"
    "  Build it in the evals checkout: make build-dist (or: cd viewer && corepack pnpm run build && node "
    "../scripts/copy-viewer.mjs)\n"
    "  Or serve a built viewer: viewport-evals ui --bundle <dir> (a directory with index.html, such as ev"
    "als/viewer/dist/app)\n"
)
"""Printed when no viewer ships with this install: a source checkout before ``make build-dist``, or a package vendored
from git (the bundle is gitignored build output). Says how to build it and how to point at one. Same text as
TypeScript's."""

SHIPPED_BUNDLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_viewer")
"""Where the wheel ships the viewer bundle: package data copied in by ``scripts/copy-viewer.mjs``."""


def shipped_bundle(path: str | None = None) -> str | None:
    """The viewer bundle shipped in the wheel (``results/_viewer``), or None when this install has none."""
    path = SHIPPED_BUNDLE if path is None else path
    return path if os.path.isfile(os.path.join(path, "index.html")) else None


def results_dir_of(directory: str | None, config: str | None, io: CliIo) -> str:
    """The results directory a command works on: the positional, else the config's."""
    if directory is not None:
        return os.path.abspath(os.path.join(io.cwd, directory))
    from .._config import load_config  # noqa: PLC0415 - config (and the agents it imports) only when needed

    cwd = os.path.dirname(os.path.join(io.cwd, config)) if config else io.cwd
    return load_config(cwd=cwd, env=io.env).results_dir


def _shown(path: str, cwd: str) -> str:
    return show_path(path, cwd)


def results_command(args: Sequence[str], io: CliIo) -> int:
    p = _Parser(prog="viewport-evals results", usage=RESULTS_HELP, add_help=False)
    p.add_argument("-h", "--help", action="store_true")
    p.add_argument("--config")
    p.add_argument("positionals", nargs="*")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(RESULTS_HELP)
        return 0
    action, *rest = ns.positionals or [None]
    if action != "reindex":
        raise UsageError(
            "missing action; try: results reindex"
            if action is None
            else f'unknown action "{action}"; try: results reindex'
        )
    if len(rest) > 1:
        raise UsageError(f'unexpected argument "{rest[1]}"')
    target = results_dir_of(rest[0] if rest else None, ns.config, io)
    r = reindex(target)
    io.stdout.write(
        f"reindexed {_shown(target, io.cwd)}: {r.runs} run{'' if r.runs == 1 else 's'}, "
        f"{r.cases} case{'' if r.cases == 1 else 's'}\n"
    )
    return 0


def _bundle_of(flag: str | None, io: CliIo) -> str | None:
    """``--bundle``, else the shipped bundle, else None (the placeholder page) with a one-line hint."""
    if flag is not None:
        bundle = os.path.abspath(os.path.join(io.cwd, flag))
        if not os.path.isfile(os.path.join(bundle, "index.html")):
            raise UsageError(f"--bundle: no index.html in {bundle}")
        return bundle
    shipped = shipped_bundle()
    if shipped is None:
        io.stderr.write(NO_BUNDLE_HINT)
    return shipped


def ui_command(args: Sequence[str], io: CliIo, *, stop: threading.Event | None = None) -> int:
    """Serve until ctrl+c, or until ``stop`` is set (tests and embedding hosts)."""
    p = _Parser(prog="viewport-evals ui", usage=UI_HELP, add_help=False)
    p.add_argument("-h", "--help", action="store_true")
    p.add_argument("--port")
    p.add_argument("--open", action="store_true")
    p.add_argument("--bundle")
    p.add_argument("--config")
    p.add_argument("positionals", nargs="*")
    ns = p.parse_args(list(args))
    if ns.help:
        io.stdout.write(UI_HELP)
        return 0
    if len(ns.positionals) > 1:
        raise UsageError(f'unexpected argument "{ns.positionals[1]}"')
    port = DEFAULT_UI_PORT
    if ns.port is not None:
        if not ns.port.isdigit() or int(ns.port) > 65535:
            raise UsageError(f'--port must be 0 to 65535, got "{ns.port}"')
        port = int(ns.port)
    bundle = _bundle_of(ns.bundle, io)
    directory = results_dir_of(ns.positionals[0] if ns.positionals else None, ns.config, io)
    try:
        server = ResultsServer(directory, port=port, bundle=bundle)
    except OSError as err:
        # EADDRINUSE on macOS, Linux and Windows; WSAEACCES when another socket holds the port exclusively.
        if err.errno in (48, 98, 10048, 10013):
            raise UsageError(f"port {port} is in use; pass --port <n> (0 picks a free one)") from err
        raise
    io.stdout.write(
        f"Viewport Evals results: {server.url}\nserving {_shown(directory, io.cwd)} (read-only, ctrl+c to stop)\n"
    )
    io.stdout.flush()
    if ns.open:
        webbrowser.open(server.url)
    server.serve_in_thread()
    stop = stop or threading.Event()
    try:
        while not stop.wait(0.2):
            pass
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
    return 0
