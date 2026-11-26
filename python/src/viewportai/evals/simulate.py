"""Simulated users (DESIGN 20.5): a turn producer writes the next user message from the conversation so far, or ends
it with ``None``. The case runner takes one as ``user=`` (after the case's own ``prompt`` / ``turns``); in code,
``converse(agent, user)`` runs the loop inside ``trace()``. Every produced message is recorded as a ``message`` event
with ``attributes.simulated: true``.

LLM personas come from existing simulators: ``openevals_user`` adapts an openevals simulated user
(``create_llm_simulated_user`` or a custom ``(trajectory, *, thread_id) -> message``). For other simulators (Scenario's
``UserSimulatorAgent``, ADK), write a producer that asks them for the next message: the producer is the integration
point. A producer's own model calls run inside the case's record and replay scope but outside the agent's capture, so
they are recorded and replayed without counting toward the agent's model calls or budget.
"""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypeAlias, cast

from viewportai.core import emit

if TYPE_CHECKING:
    from ._world import WorldInstance

__all__ = ["DEFAULT_MAX_TURNS", "Conversation", "UserTurn", "converse", "openevals_user", "simulated_message"]

DEFAULT_MAX_TURNS = 10
"""Most user turns in one simulated conversation (the case's own turns included)."""


@dataclass(slots=True)
class Conversation:
    """What a turn producer sees."""

    messages: list[dict[str, Any]]
    """Every message so far (``{"role", "content"}``), oldest first; the agent's replies are ``assistant`` messages."""
    last_reply: str | None
    """The agent's last reply, or None before the first turn."""
    turn: int
    """0-based index of the turn being produced."""
    case_id: str = ""
    worlds: Mapping[str, WorldInstance] = field(default_factory=dict[str, "WorldInstance"])
    """The run's simulated worlds, to decide what a customer would say next."""
    session: dict[str, Any] = field(default_factory=dict[str, Any])
    """State the producer keeps across its turns (persona memory, a scripted plan)."""


UserTurn: TypeAlias = Callable[
    [Conversation], "str | Mapping[str, Any] | Awaitable[str | Mapping[str, Any] | None] | None"
]
"""``(conversation) -> next user message | None``: a string, a ``{"content": ...}`` message, or None to stop."""


def simulated_message(content: str) -> dict[str, Any]:
    """The event a produced user message is recorded as."""
    return {"type": "message", "role": "user", "content": content, "attributes": {"simulated": True}}


async def next_message(user: UserTurn, conversation: Conversation) -> str | None:
    """Ask ``user`` for the next message; its content as a string, or None to stop."""
    r: Any = user(conversation)
    if inspect.isawaitable(r):
        r = await r
    if r is None:
        return None
    if isinstance(r, str):
        return r
    return _content(r)


def _content(message: object) -> str | None:
    """A message's ``content``, from a mapping or an object (LangChain messages)."""
    if isinstance(message, Mapping):
        content: object = cast("Mapping[str, object]", message).get("content")
    else:
        content = cast("object", getattr(message, "content", None))
    return None if content is None else str(content)


async def converse(
    agent: Callable[[str], Any],
    user: UserTurn,
    *,
    max_turns: int = DEFAULT_MAX_TURNS,
    worlds: Mapping[str, WorldInstance] | None = None,
    case_id: str = "",
) -> Conversation:
    """Alternate ``user`` and ``agent`` until the producer returns None or ``max_turns`` user turns ran. ``agent``
    takes the user message (sync or async) and returns its reply. Use it inside ``trace()``: each produced message is
    emitted as a simulated ``message`` event, and the agent's events are captured as usual. Returns the conversation."""
    conversation = Conversation([], None, 0, case_id, dict(worlds or {}))
    while conversation.turn < max_turns:
        text = await next_message(user, conversation)
        if text is None:
            break
        emit(simulated_message(text))
        conversation.messages.append({"role": "user", "content": text})
        reply: Any = agent(text)
        if inspect.isawaitable(reply):
            reply = await reply
        conversation.last_reply = reply if isinstance(reply, str) else "" if reply is None else str(reply)
        conversation.messages.append({"role": "assistant", "content": conversation.last_reply})
        conversation.turn += 1
    return conversation


def openevals_user(user: Callable[..., Any]) -> UserTurn:
    """An openevals simulated user as a turn producer: ``create_llm_simulated_user(system=..., model=...)`` or a custom
    ``(trajectory, *, thread_id, **kwargs) -> {"role": "user", "content": ...}``. Stop with ``max_turns`` (or a
    producer of your own that wraps this one)."""

    async def produce(conversation: Conversation) -> str | None:
        trajectory = [{"role": m["role"], "content": m["content"]} for m in conversation.messages]
        r: Any = user(trajectory, thread_id=conversation.case_id or "viewport-evals")
        if inspect.isawaitable(r):
            r = await r
        return _content(r)

    return produce
