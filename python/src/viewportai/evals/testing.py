"""Test helpers (FOUNDATIONS 9): scripted model fakes, fake tools and judges, deterministic clocks and ids.

Normative semantics for ``script`` live in spec/testing/usage.md and are identical in TypeScript::

    model = script(tool_call("lookup_order", order_id="A-1001"), reply("Refund R-1001 issued."))
    turn = model.next(ScriptRequest(messages=[...]))   # what a stack target calls per model request
    model.assert_consumed()
"""

from __future__ import annotations

import copy
import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from viewportai.core import emit, stable_json
from viewportai.core.testing import FakeClock, FakeTool, SequentialIds, collect, normalize, trajectory
from viewportai.core.testing import fake_tool as _core_fake_tool

from ._dedupe import SOURCE_ATTRIBUTE
from ._errors import ViewportEvalsError
from ._fixture import MemoryFixtureStore, memory_fixture_store
from .judges import FakeJudge, fake_judge

__all__ = [
    "FakeClock",
    "FakeJudge",
    "FakeTool",
    "MemoryFixtureStore",
    "ModelTurn",
    "ResolvedTurn",
    "Script",
    "ScriptRequest",
    "SequentialIds",
    "WhenStep",
    "collect",
    "fake_judge",
    "fake_tool",
    "memory_fixture_store",
    "normalize",
    "reply",
    "script",
    "tool_call",
    "tool_error",
    "trajectory",
    "turn",
    "when",
]

Usage = Mapping[str, int]
"""``input_tokens``, ``output_tokens``, ``cache_read_tokens``, ``cache_write_tokens``: any given replaces the
computed default."""


@dataclass(frozen=True, slots=True)
class ScriptedCall:
    name: str
    args: dict[str, Any]
    id: str | None = None
    raw: str | None = None
    """Raw arguments text that is not valid JSON (``tool_error``)."""


@dataclass(frozen=True, slots=True)
class ModelTurn:
    """One model turn: text, tool calls, or both."""

    calls: tuple[ScriptedCall, ...] = ()
    text: str | None = None
    usage: Usage | None = None


@dataclass(frozen=True, slots=True)
class ScriptRequest:
    """What a target saw, normalized across stacks, for ``when`` tests and for inspection afterwards."""

    messages: list[Any] = field(default_factory=list[Any])
    tools: list[str] = field(default_factory=list[str])
    model: str | None = None
    raw: Any = None


@dataclass(frozen=True, slots=True)
class WhenStep:
    """A turn served only when ``test(request)`` holds; otherwise skipped."""

    test: Callable[[ScriptRequest], bool]
    step: ModelTurn


@dataclass(frozen=True, slots=True)
class ResolvedCall:
    id: str
    name: str
    args: dict[str, Any]
    raw: str | None = None


@dataclass(frozen=True, slots=True)
class ResolvedTurn:
    """A served turn with ids and usage resolved."""

    index: int
    """1-based."""
    response_id: str
    model: str
    text: str
    calls: tuple[ResolvedCall, ...]
    usage: dict[str, int]
    finish_reason: Literal["tool_calls", "stop"]


def tool_call(name: str, /, *, id: str | None = None, usage: Usage | None = None, **args: Any) -> ModelTurn:
    """A model turn that calls one tool: ``tool_call("lookup_order", order_id="A-1001")``."""
    return ModelTurn(calls=(ScriptedCall(name, dict(args), id),), usage=usage)


def tool_error(name: str, /, raw: str = "{", *, id: str | None = None, usage: Usage | None = None) -> ModelTurn:
    """A model turn that calls ``name`` with arguments that are not valid JSON, so the framework rejects the call
    before running the tool (an ``invalid_tool_call``)."""
    return ModelTurn(calls=(ScriptedCall(name, {}, id, raw),), usage=usage)


def reply(text: str, /, *, usage: Usage | None = None) -> ModelTurn:
    """A model turn that answers with text and stops."""
    return ModelTurn(text=text, usage=usage)


def turn(*steps: ModelTurn, usage: Usage | None = None) -> ModelTurn:
    """Merge several steps into one model turn (parallel tool calls, or text plus calls)."""
    texts = [s.text for s in steps if s.text is not None]
    return ModelTurn(
        calls=tuple(c for s in steps for c in s.calls), text="".join(texts) if texts else None, usage=usage
    )


def when(test: Callable[[ScriptRequest], bool], step: ModelTurn, /) -> WhenStep:
    """Serve ``step`` only when ``test(request)`` is true; otherwise skip it and try the next step."""
    return WhenStep(test, step)


def estimate_output_tokens(t: ModelTurn) -> int:
    """The output-token estimate from spec/testing/usage.md."""
    body = {
        "calls": [{"args": c.raw if c.raw is not None else c.args, "name": c.name} for c in t.calls],
        "text": t.text or "",
    }
    return max(1, math.ceil(len(stable_json(body)) / 4))


class Script:
    """A script of model turns. Build one with ``script(...)``, hand a target to your stack, run, then
    ``assert_consumed()``."""

    def __init__(self, steps: Sequence[ModelTurn | WhenStep], *, model: str = "fake-model") -> None:
        self.model = model
        self.requests: list[ScriptRequest] = []
        """Every request a target received, in order."""
        self.served: list[ResolvedTurn] = []
        """Every turn served, in order."""
        self._steps = list(steps)
        self._cursor = 0
        self._output_so_far = 0

    @property
    def remaining(self) -> int:
        """Steps not yet consumed."""
        return len(self._steps) - self._cursor

    def next(self, request: ScriptRequest | None = None) -> ResolvedTurn:
        """Serve the next turn. Targets call this. Emits a ``model_call`` event into the ambient sink. Raises
        ``evals.script_exhausted`` past the end."""
        req = request or ScriptRequest()
        self.requests.append(req)
        while self._cursor < len(self._steps):
            step = self._steps[self._cursor]
            self._cursor += 1
            if isinstance(step, WhenStep) and not step.test(req):
                continue
            resolved = self._resolve(step.step if isinstance(step, WhenStep) else step)
            self.served.append(resolved)
            emit(
                {
                    "type": "model_call",
                    "model": resolved.model,
                    "provider": "fake",
                    "response_id": resolved.response_id,
                    "usage": resolved.usage,
                    "finish_reason": resolved.finish_reason,
                    "attributes": {SOURCE_ATTRIBUTE: "spans"},
                }
            )
            return resolved
        last = req.messages[-1] if req.messages else None
        raise ViewportEvalsError(
            "evals.script_exhausted",
            f"script exhausted: request #{len(self.requests)} has no scripted turn ({len(self._steps)} scripted). "
            f"Last message: {stable_json(last)[:200]}",
        )

    def assert_consumed(self) -> None:
        """Raise ``evals.script_exhausted`` when steps are left unconsumed."""
        if self.remaining > 0:
            raise ViewportEvalsError("evals.script_exhausted", f"script has {self.remaining} unconsumed turn(s)")

    def _resolve(self, t: ModelTurn) -> ResolvedTurn:
        index = len(self.served) + 1
        u: Usage = t.usage or {}
        output = u.get("output_tokens", estimate_output_tokens(t))
        usage = {"input_tokens": u.get("input_tokens", 100 + self._output_so_far), "output_tokens": output}
        for k in ("cache_read_tokens", "cache_write_tokens"):
            if k in u:
                usage[k] = u[k]
        self._output_so_far += output
        return ResolvedTurn(
            index=index,
            response_id=f"fake_{index}",
            model=self.model,
            text=t.text or "",
            calls=tuple(
                ResolvedCall(c.id or f"call_{index}_{k + 1}", c.name, c.args, c.raw) for k, c in enumerate(t.calls)
            ),
            usage=usage,
            finish_reason="tool_calls" if t.calls else "stop",
        )


def script(*steps: ModelTurn | WhenStep, model: str = "fake-model") -> Script:
    """A script of model turns, served in order."""
    return Script(steps, model=model)


def fake_tool(
    name: str,
    /,
    *,
    returns: object = None,
    raises: BaseException | str | None = None,
    handler: Callable[[dict[str, Any]], object] | None = None,
    description: str | None = None,
    input_schema: Mapping[str, Any] | None = None,
) -> FakeTool[Any]:
    """A core Tool whose behavior is scripted and whose calls are recorded (``.calls``); every call also lands in
    the trajectory as a ``tool_call`` event. With no behavior it returns ``None``."""

    def behavior(args: dict[str, Any], _context: object) -> object:
        if raises is not None:
            raise RuntimeError(raises) if isinstance(raises, str) else raises
        if handler is not None:
            return handler(args)
        return copy.deepcopy(returns)

    return _core_fake_tool(name, behavior, description=description, input_schema=input_schema)
