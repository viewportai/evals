"""Capture for the Claude Agent SDK (``claude-agent-sdk``).

.. code-block:: python

    from viewportai.evals.claude_agent_sdk import query   # same signature as the SDK's query()

    async for message in query(prompt="Refund order A-1001", options=options):
        ...

- Tool calls come from hooks merged into your options (yours still run): ``PreToolUse`` starts a call,
  ``PostToolUse`` ends it with the result, ``PostToolUseFailure`` with the error. ``SubagentStart`` /
  ``SubagentStop`` become ``agent`` events, and calls made inside a subagent are parented to it.
- Model calls come from the message stream: one ``model_call`` per assistant message id (a message delivered in
  several parts counts once), with input and cache tokens; the result's stop reason applies to the last call.
- The result message gives ``output``, and ``total_cost_usd`` is spread over the model calls by output share.
- Record and replay: the SDK runs Claude Code in a child process, so inside a recording or replaying ``trace()``
  the child is pointed at a local replay proxy (``ANTHROPIC_BASE_URL``) for the life of the query.

``capture(options)`` merges only the hooks, for code that cannot swap ``query``; it records tool calls, not model
calls. For tests, ``script(...).claude_agent_sdk()`` serves a script to the child process.
"""

from __future__ import annotations

import dataclasses
import os
from typing import TYPE_CHECKING, Any, cast

from claude_agent_sdk import ClaudeAgentOptions, HookMatcher
from claude_agent_sdk import query as sdk_query

from ._capture import Json, Timer, emit_captured, model_call_event, obj
from ._replay import current_session, start_replay_proxy
from .anthropic import anthropic_usage

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, AsyncIterable, AsyncIterator

    from viewportai.core import SinkLike

__all__ = ["capture", "query"]

_EVENTS = ("PreToolUse", "PostToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop")


class _Capture:
    """Per-query capture state: open tool calls and subagents."""

    def __init__(self, sink: SinkLike | None) -> None:
        self.sink = sink
        self._tools: dict[str, tuple[Timer, str, object, str | None]] = {}
        self._subagents: dict[str, tuple[Timer, str]] = {}

    def emit(self, e: Json) -> None:
        emit_captured({k: v for k, v in e.items() if v is not None or k == "result"}, "framework", sink=self.sink)

    def _parent(self, data: Json) -> str | None:
        aid = data.get("agent_id")
        return f"cas_{aid}" if isinstance(aid, str) and aid in self._subagents else None

    async def hook(self, input_data: Any, tool_use_id: str | None, context: Any) -> Any:
        data = obj(input_data)
        use_id = str(data.get("tool_use_id") or tool_use_id or "")
        name = data.get("hook_event_name")
        if name == "PreToolUse":
            self._tools[use_id] = (Timer(), str(data.get("tool_name")), data.get("tool_input"), self._parent(data))
        elif name in ("PostToolUse", "PostToolUseFailure"):
            opened = self._tools.pop(use_id, None)
            failed = name == "PostToolUseFailure"
            duration = data.get("duration_ms")
            e: Json = {
                "type": "tool_call",
                "tool_name": str(data.get("tool_name")),
                "call_id": use_id or None,
                "parent_id": opened[3] if opened else self._parent(data),
                "args": data.get("tool_input"),
                "started_at": opened[0].started_at if opened else None,
                "latency_ms": duration
                if isinstance(duration, (int, float))
                else opened[0].elapsed()
                if opened
                else None,
            }
            if failed:
                e["error"] = {"type": "ToolError", "message": str(data.get("error") or "tool failed")}
            else:
                e["result"] = data.get("tool_response")
            self.emit(e)
        elif name == "SubagentStart":
            self._subagents[str(data.get("agent_id"))] = (Timer(), str(data.get("agent_type") or "subagent"))
        elif name == "SubagentStop":
            aid = str(data.get("agent_id"))
            sub = self._subagents.pop(aid, None)
            last = data.get("last_assistant_message")
            self.emit(
                {
                    "type": "agent",
                    "id": f"cas_{aid}",
                    "name": str(data.get("agent_type") or (sub[1] if sub else "subagent")),
                    "started_at": sub[0].started_at if sub else None,
                    "latency_ms": sub[0].elapsed() if sub else None,
                    "output": last if isinstance(last, str) else None,
                }
            )
        return {}

    def merge(self, options: ClaudeAgentOptions | None) -> ClaudeAgentOptions:
        """``options`` with this capture's hooks appended after the user's own."""
        base = options or ClaudeAgentOptions()
        hooks: dict[Any, list[HookMatcher]] = {k: list(v) for k, v in (base.hooks or {}).items()}
        for event in _EVENTS:
            hooks.setdefault(event, []).append(HookMatcher(hooks=[self.hook]))
        return dataclasses.replace(base, hooks=hooks)


def capture(options: ClaudeAgentOptions | None = None, *, sink: SinkLike | None = None) -> ClaudeAgentOptions:
    """Merge capture hooks into Agent SDK options (tool calls and subagents; use ``query`` for model calls)."""
    return _Capture(sink).merge(options)


class _Observer:
    """Turns the message stream into model_call events and the run's output."""

    def __init__(self, cap: _Capture) -> None:
        self.cap = cap
        self._calls: dict[str, Json] = {}
        self._order: list[str] = []
        self._timer = Timer()

    def observe(self, m: object) -> None:
        kind = type(m).__name__
        if kind == "AssistantMessage":
            mid = getattr(m, "message_id", None)
            key = str(mid) if mid else str(len(self._order))
            usage = obj(getattr(m, "usage", None))
            content = list(getattr(m, "content", None) or [])
            stop = getattr(m, "stop_reason", None) or (
                "tool_use" if any(type(b).__name__ == "ToolUseBlock" for b in content) else None
            )
            known = self._calls.get(key)
            if known is not None:
                for k, v in usage.items():  # the same API message delivered in parts: keep the largest counts
                    if isinstance(v, (int, float)) and v > (known["usage"].get(k) or 0):
                        known["usage"][k] = v
                if stop:
                    known["stop"] = stop
            else:
                self._calls[key] = {
                    "model": str(getattr(m, "model", None) or "unknown"),
                    "usage": dict(usage),
                    "has_id": isinstance(mid, str),
                    "stop": stop,
                    "parent": getattr(m, "parent_tool_use_id", None),
                    "timer": self._timer,
                }
                self._order.append(key)
            self._timer = Timer()
        elif kind == "UserMessage":
            self._timer = Timer()
        elif kind == "ResultMessage":
            self._finish(m)

    def _finish(self, result: object) -> None:
        cost = getattr(result, "total_cost_usd", None)
        last = self._calls.get(self._order[-1]) if self._order else None
        stop = getattr(result, "stop_reason", None)
        if last is not None and not last.get("stop") and isinstance(stop, str):
            last["stop"] = stop
        outputs = [float(self._calls[k]["usage"].get("output_tokens") or 0) for k in self._order]
        total = sum(outputs)
        for i, key in enumerate(self._order):
            c = self._calls[key]
            usage = anthropic_usage(c["usage"]) or {}
            if isinstance(cost, (int, float)):
                usage["cost_usd"] = cost * outputs[i] / total if total > 0 else cost / len(self._order)
            timer: Timer = c["timer"]
            e = model_call_event(
                model=c["model"],
                provider="anthropic",
                response_id=key if c["has_id"] else None,
                usage=usage or None,
                finish_reason=c.get("stop"),
            )
            e["started_at"] = timer.started_at
            if c.get("parent"):
                e["parent_id"] = c["parent"]
            emit_captured(e, "framework", sink=self.cap.sink)
        self._calls.clear()
        self._order.clear()


async def query(
    *,
    prompt: str | AsyncIterable[dict[str, Any]],
    options: ClaudeAgentOptions | None = None,
    transport: Any = None,
    sink: SinkLike | None = None,
) -> AsyncIterator[Any]:
    """The SDK's ``query()``, captured: hooks merged, the message stream observed, and the child process pointed at
    the replay proxy inside a recording or replaying ``trace()``. With a string prompt the child process is closed as
    soon as the result arrives; with a streaming prompt, wrap the loop in ``contextlib.aclosing(query(...))`` to close
    it deterministically when you stop early."""
    cap = _Capture(sink)
    observer = _Observer(cap)
    merged = cap.merge(options)
    session = current_session()
    proxy = None
    if session is not None:
        env = {**os.environ, **merged.env}
        proxy = start_replay_proxy(session, upstream=env.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com"))
        proxy.start()
        merged = dataclasses.replace(merged, env={**merged.env, "ANTHROPIC_BASE_URL": proxy.url})
    inner = cast("AsyncGenerator[Any, None]", sdk_query(prompt=prompt, options=merged, transport=transport))
    single = isinstance(prompt, str)
    try:
        async for message in inner:
            observer.observe(message)
            if single and type(message).__name__ == "ResultMessage":
                # A string prompt has exactly one result: end the child process now, so a caller that returns on
                # the result does not leave it to exit after the event loop closes (with a warning).
                await inner.aclose()
                yield message
                return
            yield message
    finally:
        await inner.aclose()
        if proxy is not None:
            proxy.close()
