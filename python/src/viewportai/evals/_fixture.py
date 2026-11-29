"""Fixtures (``evals/fixture/v1``): everything recorded for one case or test. Written with core's stable JSON
(sorted keys, ECMAScript numbers, 2-space indent), atomically, so diffs are minimal, parallel workers never see a
half-written file, and a fixture written by Python is byte-identical to one written by TypeScript."""

from __future__ import annotations

import contextlib
import os
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

from viewportai.core import parse_json, stable_json

from ._errors import FixtureError
from ._generated import VERSION
from ._paths import replace_with_retry, to_posix
from ._util import is_plain_object, sha256_hex

if TYPE_CHECKING:
    from collections.abc import Mapping

FIXTURE_SCHEMA_URL = "https://getviewport.com/schemas/evals/fixture/v1.json"

Fixture = dict[str, Any]
"""``{ $schema?, id, case_hash?, recorded_at?, recorder?, runs: [{ exchanges?, trajectory }], judgments? }``."""


def case_hash(c: Mapping[str, Any]) -> str:
    """``sha256:<hex>`` of canonical ``{input, agent, runs}``: what invalidates a recording."""
    return "sha256:" + sha256_hex(
        stable_json({"input": c.get("input"), "agent": c.get("agent"), "runs": c.get("runs", 1)})
    )


def staleness(c: Mapping[str, Any], f: Mapping[str, Any]) -> str | None:
    """Why a fixture cannot serve this case, or None when it can."""
    if f.get("case_hash") is not None and f["case_hash"] != case_hash(c):
        return "the case input, agent or runs changed"
    runs = c.get("runs", 1)
    n = len(f["runs"])
    if n < runs:
        return f"{n} recorded run{'' if n == 1 else 's'}, case asks for {runs}"
    return None


def fixture_path_for(c: Mapping[str, Any], case_file: str, fixtures_dir: str | None = None) -> str:
    """``<case dir>/__fixtures__/<id>.fixture.json``, or ``<fixtures_dir>/<id>.fixture.json``, or ``c.fixture``.

    Always POSIX: the path is a store key and is printed in messages, so it reads the same on every OS (Windows file
    APIs accept ``/``)."""
    if c.get("fixture") is not None:
        return to_posix(os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(case_file)), c["fixture"])))
    if fixtures_dir is not None:
        return to_posix(os.path.join(fixtures_dir, f"{c['id']}.fixture.json"))
    return to_posix(os.path.join(os.path.dirname(case_file), "__fixtures__", f"{c['id']}.fixture.json"))


class FixtureStore(Protocol):
    """Where fixtures are read and written. Files by default; pluggable (object storage, a database)."""

    def read(self, path: str) -> Fixture | None: ...
    def write(self, path: str, fixture: Fixture) -> None: ...


def parse_fixture(text: str, path: str) -> Fixture:
    ok, value = parse_json(text)
    if not ok:
        raise FixtureError("evals.fixture_invalid", f"{path}: not valid JSON")
    if not is_plain_object(value) or not isinstance(value.get("id"), str) or not isinstance(value.get("runs"), list):
        raise FixtureError("evals.fixture_invalid", f"{path}: expected {{ id, runs: [...] }} (evals/fixture/v1)")
    for i, r in enumerate(value["runs"]):
        if (
            not is_plain_object(r)
            or not is_plain_object(r.get("trajectory"))
            or not isinstance(r["trajectory"].get("events"), list)
        ):
            raise FixtureError(
                "evals.fixture_invalid", f"{path}: runs[{i}].trajectory must be a trajectory with events"
            )
    return dict(value)


def format_fixture(f: Mapping[str, Any]) -> str:
    """Stable JSON, 2-space indent, trailing newline."""
    return stable_json(f, indent=2) + "\n"


def _outside(root: str, p: str) -> bool:
    rel = os.path.relpath(p, root) if os.path.splitdrive(p)[0] == os.path.splitdrive(root)[0] else p
    return rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel)


def _real_dir(directory: str) -> str:
    """The real path of ``directory``: its nearest existing ancestor resolved, plus the parts that do not exist yet."""
    rest: list[str] = []
    at = directory
    while not os.path.lexists(at):
        parent = os.path.dirname(at)
        if parent == at:
            break
        rest.insert(0, os.path.basename(at))
        at = parent
    return os.path.join(os.path.realpath(at), *rest)


def assert_contained(path: str, root: str) -> None:
    """Refuse a path inside the project (a fixture, an imported case, a results file) whose directory really lives
    outside it, through a symlinked directory (a cloned repo can commit ``__fixtures__ -> ~/.ssh`` or
    ``.viewport -> ~``). A path outside the project is an
    explicit choice and is written as given; the file itself is replaced by rename, which never writes through a
    symlink. Same rule as TypeScript's ``assertContained``."""
    base = os.path.abspath(root)
    target = os.path.abspath(path)
    if _outside(base, target):
        return
    real_base = _real_dir(base)
    real = _real_dir(os.path.dirname(target))
    if _outside(real_base, real):
        raise FixtureError(
            "evals.fixture_invalid",
            f"{path}: not writing outside the project: its directory resolves to {real}, outside {real_base} "
            "(a symlinked directory?)",
        )


class FileFixtureStore:
    """Fixtures as files, written atomically (temp file plus rename), kept inside ``root`` (default: the working
    directory at write time) as ``assert_contained`` describes. The runner uses the config's ``root_dir``."""

    def __init__(self, root: str | None = None) -> None:
        self._root = root

    def read(self, path: str) -> Fixture | None:
        try:
            text = Path(path).read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        return parse_fixture(text, path)

    def write(self, path: str, fixture: Fixture) -> None:
        root = self._root if self._root is not None else os.getcwd()
        target = Path(path)
        # Before mkdir, which would create directories through the link, and after, in case one appeared.
        assert_contained(path, root)
        target.parent.mkdir(parents=True, exist_ok=True)
        assert_contained(path, root)
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(format_fixture(fixture))
            replace_with_retry(tmp, target)
        except BaseException:
            with contextlib.suppress(OSError):
                Path(tmp).unlink()
            raise


file_fixture_store = FileFixtureStore()


class PosixKeyDict(dict[str, Fixture]):
    """A dict keyed by POSIX path: ``files[str(tmp_path / "a.fixture.json")]`` finds the entry on Windows too."""

    def __init__(self, initial: Mapping[str, Fixture] | None = None) -> None:
        super().__init__({to_posix(k): v for k, v in (initial or {}).items()})

    def __getitem__(self, key: str) -> Fixture:
        return super().__getitem__(to_posix(key))

    def __setitem__(self, key: str, value: Fixture) -> None:
        super().__setitem__(to_posix(key), value)

    def __delitem__(self, key: str) -> None:
        super().__delitem__(to_posix(key))

    def __contains__(self, key: object) -> bool:
        return super().__contains__(to_posix(key) if isinstance(key, str) else key)

    def get(self, key: str, default: Fixture | None = None) -> Fixture | None:  # type: ignore[override]
        return super().get(to_posix(key), default)


class MemoryFixtureStore:
    """An in-memory store for tests. ``files`` is keyed by POSIX path, so ``C:\\p\\a.fixture.json`` and
    ``C:/p/a.fixture.json`` are one entry; writes round-trip through stable JSON."""

    def __init__(self, initial: Mapping[str, Fixture] | None = None) -> None:
        self.files: PosixKeyDict = PosixKeyDict(initial)

    def read(self, path: str) -> Fixture | None:
        return self.files.get(path)

    def write(self, path: str, fixture: Fixture) -> None:
        self.files[path] = parse_fixture(format_fixture(fixture), path)


def memory_fixture_store(initial: Mapping[str, Fixture] | None = None) -> MemoryFixtureStore:
    return MemoryFixtureStore(initial)


def new_fixture(
    c: Mapping[str, Any],
    runs: list[dict[str, Any]],
    recorded_at: str,
    judgments: Mapping[str, Any] | None = None,
) -> Fixture:
    f: Fixture = {
        "$schema": FIXTURE_SCHEMA_URL,
        "id": c["id"],
        "case_hash": case_hash(c),
        "recorded_at": recorded_at,
        "recorder": {"package": "viewport-evals", "version": VERSION, "language": "python"},
        "runs": runs,
    }
    if judgments:
        f["judgments"] = dict(judgments)
    return f


_JSON_TYPES = (str, int, float, bool, list, dict, type(None))
"""Anything else (the matcher's missing sentinel) keys as null, like TypeScript's ``undefined``."""


def _json_or_null(value: object) -> object:
    return value if isinstance(value, _JSON_TYPES) else None  # pyright: ignore[reportUnknownVariableType]


def judgment_key(judge: str, rubric: str, threshold: float | None, value: object) -> str:
    """Cache key for a judge verdict: the judge, the rubric and threshold, and the value judged."""
    return "sha256:" + sha256_hex(
        stable_json({"judge": judge, "rubric": rubric, "threshold": threshold, "value": _json_or_null(value)})
    )
