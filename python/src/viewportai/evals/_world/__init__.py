"""Simulated worlds: plain JSON state plus core Tools that act on it, with change tracking, rollback and end-state
assertions (DESIGN 20.1). Public names are re-exported from ``viewportai.evals``."""

from ._diff import WorldChange, apply_changes, diff_state
from ._expect import assert_worlds, rebuild_state
from ._paths import format_world_path, parse_world_path
from ._world import World, WorldCall, WorldError, WorldFault, WorldInstance, world

__all__ = [
    "World",
    "WorldCall",
    "WorldChange",
    "WorldError",
    "WorldFault",
    "WorldInstance",
    "apply_changes",
    "assert_worlds",
    "diff_state",
    "format_world_path",
    "parse_world_path",
    "rebuild_state",
    "world",
]
