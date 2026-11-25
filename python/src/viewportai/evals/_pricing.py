"""Cost from usage. Prices are data (spec/pricing/v1.json, embedded by codegen) so both languages agree."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, TypedDict

from ._generated import PRICING
from ._trajectory import model_calls


class ModelPrice(TypedDict, total=False):
    """USD per one million tokens. A missing cache price falls back to the input price."""

    input: float
    output: float
    cache_read: float
    cache_write: float


PriceTable = Mapping[str, ModelPrice]


def _flatten() -> dict[str, ModelPrice]:
    out: dict[str, ModelPrice] = {}
    for p in PRICING["providers"].values():
        out.update(p["models"])
    return out


DEFAULT_PRICES: PriceTable = _flatten()
"""The bundled table, flattened across providers."""


def merge_prices(overrides: Mapping[str, ModelPrice] | None = None, base: PriceTable = DEFAULT_PRICES) -> PriceTable:
    return {**base, **(overrides or {})}


def find_price(model: str, table: PriceTable) -> ModelPrice | None:
    """Exact id, then the id without a ``provider/`` prefix, then the longest prefix key. Case-insensitive."""
    lower = model.lower()
    stripped = lower[lower.rfind("/") + 1 :] if "/" in lower else lower
    entries = [(k.lower(), v) for k, v in table.items()]
    for candidate in (lower, stripped):
        for k, v in entries:
            if k == candidate:
                return v
    best: tuple[int, ModelPrice] | None = None
    for candidate in (lower, stripped):
        for k, v in entries:
            if candidate.startswith(k) and (best is None or len(k) > best[0]):
                best = (len(k), v)
    return best[1] if best else None


def call_cost(e: Mapping[str, Any], table: PriceTable) -> float | None:
    """Cost of one model call, or None when it reports none and the model has no price."""
    u: Mapping[str, Any] = e.get("usage") or {}
    cost = u.get("cost_usd")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool):
        return cost
    p = find_price(str(e.get("model", "")), table)
    if p is None:
        return None
    inp = u.get("input_tokens") or 0
    read = u.get("cache_read_tokens") or 0
    write = u.get("cache_write_tokens") or 0
    uncached = max(0, inp - read - write)
    pin = p.get("input", 0)
    return (
        uncached * pin
        + read * p.get("cache_read", pin)
        + write * p.get("cache_write", pin)
        + (u.get("output_tokens") or 0) * p.get("output", 0)
    ) / 1_000_000


def round_usd(x: float) -> float:
    """Round half up to 10 decimals, identically in both languages."""
    return math.floor(x * 1e10 + 0.5) / 1e10


@dataclass(frozen=True, slots=True)
class CostSummary:
    usd: float
    unpriced: list[str] = field(default_factory=list[str])
    """Models with no reported cost and no price, in first-seen order."""


def trajectory_cost(t: Mapping[str, Any], table: PriceTable) -> CostSummary:
    usd = 0.0
    unpriced: list[str] = []
    for m in model_calls(t):
        c = call_cost(m, table)
        if c is None:
            model = str(m.get("model", ""))
            if model not in unpriced:
                unpriced.append(model)
        else:
            usd += c
    return CostSummary(round_usd(usd), unpriced)
