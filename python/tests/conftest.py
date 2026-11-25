from __future__ import annotations

from pathlib import Path

import pytest

SPEC = Path(__file__).resolve().parents[2] / "spec"


@pytest.fixture
def spec_dir() -> Path:
    return SPEC


from collections.abc import Iterator  # noqa: E402

from fake_upstream import FakeUpstream  # noqa: E402


@pytest.fixture
def upstream() -> Iterator[FakeUpstream]:
    u = FakeUpstream()
    yield u
    u.close()
