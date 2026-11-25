"""Invariants (``invariant/v1``): rules over a whole trajectory, the same document Viewport HITL enforces before
each action. Evals checks them after the run: in YAML (``expect.invariants``) and with ``t.upholds()`` and
``t.violations()``."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .._trajectory import as_json
from .evaluate import Violation, assert_invariants, find_violations
from .load import Invariant, InvariantWarning, ParsedInvariants, invariant_list, load_invariants, parse_invariants_file

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence


def violations(invariants: Mapping[str, Any] | Sequence[Mapping[str, Any]], trajectory: object) -> list[Violation]:
    """Every violation of ``invariants`` in a trajectory, in invariant order then event order. Raises
    ``InvariantLoadError`` for an invalid document."""
    return find_violations(invariant_list(invariants), as_json(trajectory))


__all__ = [
    "Invariant",
    "InvariantWarning",
    "ParsedInvariants",
    "Violation",
    "assert_invariants",
    "find_violations",
    "invariant_list",
    "load_invariants",
    "parse_invariants_file",
    "violations",
]
