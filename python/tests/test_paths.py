"""Paths at the boundary: Windows inputs (``ntpath``) on any OS, and the POSIX keys fixtures and results rely on."""

from __future__ import annotations

import errno
import ntpath
import os
import posixpath
from pathlib import Path

import pytest

from viewportai.evals import _paths
from viewportai.evals._errors import FixtureError
from viewportai.evals._fixture import FileFixtureStore, MemoryFixtureStore, fixture_path_for
from viewportai.evals._paths import is_within, posix_relative, replace_with_retry, same_path, show_path, to_posix
from viewportai.evals.results._documents import display_path


def test_to_posix_turns_windows_separators_into_slashes_and_leaves_posix_alone() -> None:
    assert to_posix("C:\\Users\\dev\\evals\\a.yaml", ntpath) == "C:/Users/dev/evals/a.yaml"
    assert to_posix("evals\\__fixtures__\\a.fixture.json", ntpath) == "evals/__fixtures__/a.fixture.json"
    assert to_posix("\\\\server\\share\\a.yaml", ntpath) == "//server/share/a.yaml"
    assert to_posix("C:/mixed\\seps/a.yaml", ntpath) == "C:/mixed/seps/a.yaml"
    assert to_posix(Path("evals") / "a.yaml") == "evals/a.yaml"
    # On POSIX a backslash is a file name character, not a separator.
    assert to_posix("/p/odd\\name.yaml", posixpath) == "/p/odd\\name.yaml"


def test_relative_and_shown_paths_are_posix_with_drive_letters_compared_case_insensitively() -> None:
    assert posix_relative("C:\\proj", "C:\\proj\\evals\\a.yaml", ntpath) == "evals/a.yaml"
    assert posix_relative("c:\\Proj", "C:\\proj\\evals\\a.yaml", ntpath) == "evals/a.yaml"
    assert posix_relative("C:\\proj", "C:\\proj", ntpath) == ""
    assert posix_relative("C:\\proj", "D:\\other\\a.yaml", ntpath) == "D:/other/a.yaml"
    assert show_path("C:\\proj\\.viewport\\evals\\runs", "C:\\proj", ntpath) == ".viewport/evals/runs"
    assert show_path("C:\\proj", "C:\\proj", ntpath) == "."
    assert show_path("C:\\proj\\a.yaml", None, ntpath) == "C:/proj/a.yaml"
    assert show_path("/proj/evals/a.yaml", "/proj", posixpath) == "evals/a.yaml"
    # A relative path is relative to the process working directory, as for any file API.
    assert show_path(os.path.join("evals", "a.yaml"), os.getcwd()) == "evals/a.yaml"


def test_is_within_and_same_path_never_compare_raw_strings() -> None:
    assert is_within("C:\\runs", "C:\\runs\\evr_A\\run.json", ntpath)
    assert is_within("C:\\runs", "c:\\RUNS\\evr_A\\run.json", ntpath)
    assert is_within("C:\\runs\\", "C:/runs/evr_A", ntpath)
    assert is_within("C:\\runs", "C:\\runs", ntpath)
    assert not is_within("C:\\runs", "C:\\runs-old\\run.json", ntpath)
    assert not is_within("C:\\runs", "C:\\runs\\..\\secret", ntpath)
    assert not is_within("C:\\runs", "D:\\runs\\x", ntpath)
    assert is_within("/runs", "/runs/..data/x", posixpath)
    assert not is_within("/runs", "/runsx/a", posixpath)
    assert same_path("C:\\Proj\\a.json", "c:/proj/A.json", ntpath)
    assert not same_path("/proj/a.json", "/proj/A.json", posixpath)


def test_fixture_paths_and_memory_store_keys_are_posix_on_every_os() -> None:
    assert fixture_path_for({"id": "a"}, os.path.join("evals", "a.yaml")) == "evals/__fixtures__/a.fixture.json"
    assert fixture_path_for({"id": "a"}, "evals/a.yaml", os.path.join("fx", "nested")) == "fx/nested/a.fixture.json"
    store = MemoryFixtureStore({os.path.join("evals", "__fixtures__", "a.fixture.json"): {"id": "a", "runs": []}})
    assert store.read("evals/__fixtures__/a.fixture.json") == {"id": "a", "runs": []}
    assert list(store.files) == ["evals/__fixtures__/a.fixture.json"]
    native = os.path.join("evals", "__fixtures__", "a.fixture.json")
    assert native in store.files and store.files[native]["id"] == "a" and store.files.get(native) is not None
    assert 1 not in store.files
    del store.files[native]
    assert store.files.get(native) is None


def test_display_path_shows_a_case_file_relative_to_cwd_with_slashes(tmp_path: Path) -> None:
    assert display_path(str(tmp_path / "evals" / "a.yaml"), str(tmp_path)) == "evals/a.yaml"
    assert display_path(os.path.join("evals", "a.yaml")) == "evals/a.yaml"


def test_replace_with_retry_replaces_and_retries_while_the_target_is_busy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "a.tmp").write_text("new", encoding="utf-8")
    (tmp_path / "a.json").write_text("old", encoding="utf-8")
    replace_with_retry(tmp_path / "a.tmp", tmp_path / "a.json")
    assert (tmp_path / "a.json").read_text(encoding="utf-8") == "new"

    real = os.replace
    calls: list[str] = []

    def no_sleep(_s: float) -> None:
        return None

    def busy_twice(src: str, dst: str) -> None:
        calls.append(src)
        if len(calls) <= 2:
            raise PermissionError(errno.EACCES, "in use by another process")
        real(src, dst)

    monkeypatch.setattr(_paths.os, "replace", busy_twice)
    monkeypatch.setattr(_paths.time, "sleep", no_sleep)
    (tmp_path / "b.tmp").write_text("b", encoding="utf-8")
    replace_with_retry(tmp_path / "b.tmp", tmp_path / "a.json")
    assert len(calls) == 3 and (tmp_path / "a.json").read_text(encoding="utf-8") == "b"

    calls.clear()
    with pytest.raises(PermissionError):
        replace_with_retry(tmp_path / "b.tmp", tmp_path / "a.json", attempts=2)
    monkeypatch.setattr(_paths.os, "replace", real)
    with pytest.raises(FileNotFoundError):
        replace_with_retry(tmp_path / "missing", tmp_path / "c.json")


def _contain_layout(tmp_path: Path) -> tuple[Path, Path]:
    project, elsewhere = tmp_path / "project", tmp_path / "elsewhere"
    (project / "evals").mkdir(parents=True)
    elsewhere.mkdir()
    (project / "evals" / "__fixtures__").symlink_to(elsewhere, target_is_directory=True)
    return project, elsewhere


def test_fixture_writes_refuse_a_directory_symlinked_out_of_the_project(tmp_path: Path) -> None:
    project, elsewhere = _contain_layout(tmp_path)
    store = FileFixtureStore(str(project))
    with pytest.raises(FixtureError, match="not writing outside the project"):
        store.write(str(project / "evals/__fixtures__/a.fixture.json"), {"id": "a", "runs": []})
    with pytest.raises(FixtureError, match="not writing outside the project"):
        store.write(str(project / "evals/__fixtures__/deep/er/a.fixture.json"), {"id": "a", "runs": []})
    assert list(elsewhere.iterdir()) == []


def test_fixture_writes_inside_the_project_through_inner_links_and_to_explicit_outside_paths(tmp_path: Path) -> None:
    project, elsewhere = _contain_layout(tmp_path)
    store = FileFixtureStore(str(project))
    (project / "real").mkdir()
    (project / "inner").symlink_to(project / "real", target_is_directory=True)
    store.write(str(project / "evals/new/a.fixture.json"), {"id": "a", "runs": []})
    store.write(str(project / "inner/a.fixture.json"), {"id": "a", "runs": []})
    store.write(str(elsewhere / "explicit.fixture.json"), {"id": "a", "runs": []})
    assert (project / "evals/new/a.fixture.json").exists()
    assert (project / "real/a.fixture.json").exists()
    assert [p.name for p in elsewhere.iterdir()] == ["explicit.fixture.json"]
