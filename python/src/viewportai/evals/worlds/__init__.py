"""``viewportai.evals.worlds``: ready-made simulated worlds. Each is a frozen ``World`` with documented state, realistic
tools and seeds that deep-merge over an empty default. ``@viewportai/evals/worlds`` has the same state shapes and tool
semantics, pinned by spec/conformance/worlds::

    from viewportai.evals.worlds import payments

    w = payments.create({"customers": {"CU-1": {"id": "CU-1", "name": "Ada", "email": "ada@example.com",
                                                 "card": {"brand": "visa", "last4": "4242", "status": "valid"}}}})

Add tools to a copy: ``my_crm = crm.extend("my_crm")``.
"""

from __future__ import annotations

from types import MappingProxyType
from typing import TYPE_CHECKING, Final

from ._calendar import calendar
from ._crm import crm
from ._inbox import inbox
from ._payments import PAYMENTS_INVARIANTS, payments

if TYPE_CHECKING:
    from collections.abc import Mapping

    from .._world import World

PACKS: Final[Mapping[str, World]] = MappingProxyType(
    {"calendar": calendar, "crm": crm, "inbox": inbox, "payments": payments}
)
"""Every pack by name. YAML ``use: crm`` resolves here when the config registers no world of that name."""

__all__ = ["PACKS", "PAYMENTS_INVARIANTS", "calendar", "crm", "inbox", "payments"]
