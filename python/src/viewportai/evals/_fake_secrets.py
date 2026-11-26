"""Conformance data files cannot compute, so a fake secret is written ``{{fake:<head>|<tail>}}`` and joined on load."""

from __future__ import annotations

import re
from typing import Any, cast

_FAKE = re.compile(r"\{\{fake:([^|}]*)\|([^}]*)\}\}")


def expand_fakes(value: Any) -> Any:
    """Expand ``{{fake:head|tail}}`` to ``headtail`` in every string value of a loaded document."""
    if isinstance(value, str):
        return _FAKE.sub(r"\1\2", value)
    if isinstance(value, list):
        return [expand_fakes(v) for v in value]  # pyright: ignore[reportUnknownVariableType]
    if isinstance(value, dict):
        return {k: expand_fakes(v) for k, v in cast("dict[str, Any]", value).items()}
    return value
