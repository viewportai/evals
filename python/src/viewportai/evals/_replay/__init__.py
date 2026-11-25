"""Model-boundary record and replay: a VCR for model providers.

.. code-block:: python

    session = ReplaySession(mode="auto", exchanges=fixture["runs"][0].get("exchanges", []))
    with replay_scope(session):
        answer = agent.run("Refund order 42")
    if session.recorded_count:
        print(f"recorded {session.recorded_count} model calls, this spent money")
    fixture["runs"][0]["exchanges"] = session.exchanges
"""

from ._types import (
    Exchange,
    ExchangeRequest,
    ExchangeResponse,
    ReplayMiss,
    ReplayMode,
    ServedResponse,
    SseEvent,
    WireRequest,
    WireResponse,
)
from .errors import ReplayMissError, ReplayUnusedError
from .key import JsonValue, match_key, stable_json
from .normalize import DEFAULT_HOSTS, DEFAULT_IGNORE
from .proxy import UPSTREAM_HEADER, ReplayProxy, start_replay_proxy
from .session import ReplaySession, is_transient_status
from .transport import current_session, install, replay_scope, uninstall

__all__ = [
    "DEFAULT_HOSTS",
    "DEFAULT_IGNORE",
    "UPSTREAM_HEADER",
    "Exchange",
    "ExchangeRequest",
    "ExchangeResponse",
    "JsonValue",
    "ReplayMiss",
    "ReplayMissError",
    "ReplayMode",
    "ReplayProxy",
    "ReplaySession",
    "ReplayUnusedError",
    "ServedResponse",
    "SseEvent",
    "WireRequest",
    "WireResponse",
    "current_session",
    "install",
    "is_transient_status",
    "match_key",
    "replay_scope",
    "stable_json",
    "start_replay_proxy",
    "uninstall",
]
