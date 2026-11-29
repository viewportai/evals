"""Capture for LangGraph and LangChain (``langgraph``, ``langchain-core``).

Installed automatically by ``trace()``: a callback handler attached to every run through LangChain's
``register_configure_hook``, enabled by ``VIEWPORT_EVALS_LANGCHAIN`` (set to ``true`` by ``auto_instrument()``; set
it to ``false`` to opt out). It runs inline, so events are in the trajectory when the block ends, and emits only
inside a ``trace()`` scope.

=======================================  ===========================================================
callback                                 event
=======================================  ===========================================================
graph and subgraph runs (``on_chain_*``)  ``agent`` (the graph's name), parent of what ran inside it
``on_chat_model_start`` + ``on_llm_end``  ``model_call`` with ``usage_metadata`` (cache reads, writes)
``invalid_tool_calls`` on the answer     ``tool_call`` with error ``invalid_tool_call``
``on_tool_start`` + ``on_tool_end/error``  ``tool_call`` (a ``ToolMessage`` with ``status="error"`` fails)
=======================================  ===========================================================

Pass ``ViewportCallbackHandler()`` in ``config["callbacks"]`` to capture without the global hook. For tests,
``script(...).langgraph()`` is a chat model (with ``bind_tools``) that plays the script.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from contextvars import ContextVar
from typing import Any
from uuid import UUID

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult, LLMResult
from langchain_core.tracers.context import register_configure_hook
from pydantic import ConfigDict
from viewportai.core import SinkLike

from ._capture import Json, Timer, arr, emit_captured, model_call_event, obj, parse_args, usage_of
from ._instrument import capturing
from .testing import Script

__all__ = ["ENV_VAR", "ScriptedChatModel", "ViewportCallbackHandler", "auto_instrument", "langchain_usage"]

ENV_VAR = "VIEWPORT_EVALS_LANGCHAIN"
_GRAPH_CLASSES = frozenset({"CompiledStateGraph", "CompiledGraph", "Pregel"})


def langchain_usage(u: object) -> Json | None:
    """LangChain ``usage_metadata`` (input already includes cache) to core Usage."""
    d = obj(u)
    if not d:
        return None
    i, o = obj(d.get("input_token_details")), obj(d.get("output_token_details"))
    return usage_of(
        input=d.get("input_tokens"),
        output=d.get("output_tokens"),
        cache_read=i.get("cache_read"),
        cache_write=i.get("cache_creation"),
        reasoning=o.get("reasoning"),
    )


def _last_id(serialized: object) -> str | None:
    ids = arr(obj(serialized).get("id"))
    return str(ids[-1]) if ids else None


def _text(content: object) -> str:
    if isinstance(content, str):
        return content
    blocks: list[object] = arr(content)
    if blocks or isinstance(content, list):
        return "".join(str(obj(b).get("text")) if isinstance(obj(b).get("text"), str) else str(b) for b in blocks)
    return str(content)


def _jsonable(v: object) -> object:
    if v is None or isinstance(v, (str, int, float, bool, list, dict)):
        return v  # pyright: ignore[reportUnknownVariableType]
    dump = getattr(v, "model_dump", None)
    return dump() if callable(dump) else str(v)


class _Run:
    __slots__ = ("agent", "model", "parent", "provider", "timer", "tool")

    def __init__(self, parent: UUID | None) -> None:
        self.parent = parent
        self.agent: str | None = None
        self.timer = Timer()
        self.model: str | None = None
        self.provider: str | None = None
        self.tool: tuple[str, str | None, object] | None = None


class ViewportCallbackHandler(BaseCallbackHandler):
    """The callback handler. One instance can serve many concurrent runs."""

    name = "viewport_evals"
    run_inline = True
    raise_error = False

    def __init__(self, *, sink: SinkLike | None = None) -> None:
        super().__init__()
        self.sink = sink
        self._runs: dict[UUID, _Run] = {}

    def _emit(self, e: Json) -> None:
        # The global hook follows the scope's instrument option; a handler given a sink is always explicit.
        if self.sink is None and not capturing("langgraph"):
            return
        emit_captured(e, "framework", sink=self.sink)

    def _parent_of(self, parent: UUID | None) -> str | None:
        hops = 0
        while parent is not None and hops < 1000:
            run = self._runs.get(parent)
            if run is None:
                return None
            if run.agent is not None:
                return f"lc_{parent}"
            parent, hops = run.parent, hops + 1
        return None

    # ---------------------------------------------------------------- graphs

    def on_chain_start(
        self,
        serialized: dict[str, Any] | None,
        inputs: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        run = _Run(parent_run_id)
        cls = _last_id(serialized)
        is_graph = (cls in _GRAPH_CLASSES) or (parent_run_id is None and not (metadata or {}).get("langgraph_node"))
        if is_graph:
            run.agent = str(kwargs.get("name") or cls or "graph")
        self._runs[run_id] = run

    def _end_chain(self, run_id: UUID, error: BaseException | None = None) -> None:
        run = self._runs.get(run_id)
        if run is not None and run.agent is not None:
            e: Json = {
                "type": "agent",
                "id": f"lc_{run_id}",
                "parent_id": self._parent_of(run.parent),
                "name": run.agent,
                "started_at": run.timer.started_at,
                "latency_ms": run.timer.elapsed(),
                "error": {"type": type(error).__name__, "message": str(error)} if error is not None else None,
            }
            self._emit({k: v for k, v in e.items() if v is not None})
        self._runs.pop(run_id, None)

    def on_chain_end(self, outputs: Any, *, run_id: UUID, **kwargs: Any) -> None:
        self._end_chain(run_id)

    def on_chain_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self._end_chain(run_id, error)

    # ---------------------------------------------------------------- models

    def on_chat_model_start(
        self,
        serialized: dict[str, Any] | None,
        messages: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        params = obj(kwargs.get("invocation_params"))
        meta = metadata or {}
        run = _Run(parent_run_id)
        model = meta.get("ls_model_name") or params.get("model") or params.get("model_name") or _last_id(serialized)
        run.model = str(model) if model is not None else None
        run.provider = str(meta["ls_provider"]) if meta.get("ls_provider") is not None else None
        self._runs[run_id] = run

    def on_llm_start(
        self,
        serialized: dict[str, Any] | None,
        prompts: list[str],
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        **kwargs: Any,
    ) -> None:
        self.on_chat_model_start(serialized, [], run_id=run_id, parent_run_id=parent_run_id, **kwargs)

    def on_llm_end(self, response: LLMResult, *, run_id: UUID, **kwargs: Any) -> None:
        run = self._runs.pop(run_id, None)
        gens = response.generations[0] if response.generations else []
        gen = gens[0] if gens else None
        message: BaseMessage | None = gen.message if isinstance(gen, ChatGeneration) else None
        meta = obj(message.response_metadata) if message is not None else {}
        token_usage = obj(obj(response.llm_output).get("token_usage"))
        usage = langchain_usage(getattr(message, "usage_metadata", None)) or (
            usage_of(input=token_usage.get("prompt_tokens"), output=token_usage.get("completion_tokens"))
            if token_usage
            else None
        )
        finish = meta.get("finish_reason") or meta.get("stop_reason")
        parent = self._parent_of(run.parent if run else None)
        e = model_call_event(
            model=str(meta.get("model_name") or meta.get("model") or (run.model if run else None) or "unknown"),
            provider=run.provider if run else None,
            response_id=message.id if message is not None and isinstance(message.id, str) else None,
            usage=usage,
            finish_reason=finish if isinstance(finish, str) else None,
            timer=run.timer if run else None,
        )
        self._emit({**e, "id": f"lc_{run_id}", **({"parent_id": parent} if parent else {})})
        for bad in arr(getattr(message, "invalid_tool_calls", None)):
            b = obj(bad)
            tc: Json = {
                "type": "tool_call",
                "tool_name": str(b.get("name") or "unknown"),
                "call_id": b.get("id") if isinstance(b.get("id"), str) else None,
                "parent_id": parent,
                "args": parse_args(b.get("args")),
                "error": {"type": "invalid_tool_call", "message": str(b.get("error") or "invalid tool call")},
            }
            self._emit({k: v for k, v in tc.items() if v is not None})

    def on_llm_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        run = self._runs.pop(run_id, None)
        parent = self._parent_of(run.parent if run else None)
        e = model_call_event(
            model=(run.model if run else None) or "unknown",
            provider=run.provider if run else None,
            timer=run.timer if run else None,
            error=error,
        )
        self._emit({**e, "id": f"lc_{run_id}", **({"parent_id": parent} if parent else {})})

    # ---------------------------------------------------------------- tools

    def on_tool_start(
        self,
        serialized: dict[str, Any] | None,
        input_str: str,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        inputs: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        run = _Run(parent_run_id)
        name = kwargs.get("name") or obj(serialized).get("name") or _last_id(serialized) or "unknown"
        call_id = kwargs.get("tool_call_id")
        run.tool = (
            str(name),
            call_id if isinstance(call_id, str) else None,
            inputs if inputs is not None else parse_args(input_str),
        )
        self._runs[run_id] = run

    def _end_tool(self, run_id: UUID, outcome: Json) -> None:
        run = self._runs.pop(run_id, None)
        if run is None or run.tool is None:
            return
        name, call_id, args = run.tool
        e: Json = {
            "type": "tool_call",
            "id": f"lc_{run_id}",
            "parent_id": self._parent_of(run.parent),
            "tool_name": name,
            "call_id": call_id,
            "args": args,
            **outcome,
            "started_at": run.timer.started_at,
            "latency_ms": run.timer.elapsed(),
        }
        self._emit({k: v for k, v in e.items() if v is not None or k == "result"})

    def on_tool_end(self, output: Any, *, run_id: UUID, **kwargs: Any) -> None:
        message = output if isinstance(output, ToolMessage) else None
        if message is None:
            update = getattr(output, "update", None)  # a Command carrying the ToolMessage
            msgs = arr(obj(update).get("messages"))
            message = next((m for m in msgs if isinstance(m, ToolMessage)), None)
        if message is not None and message.status == "error":
            self._end_tool(run_id, {"error": {"type": "ToolError", "message": _text(message.content)}})
            return
        result = parse_args(_text(message.content)) if message is not None else _jsonable(output)
        self._end_tool(run_id, {"result": result})

    def on_tool_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self._end_tool(run_id, {"error": {"type": type(error).__name__, "message": str(error)}})


_hook_var: ContextVar[ViewportCallbackHandler | None] = ContextVar("viewportai_evals_langchain", default=None)
_installed = False


def auto_instrument() -> None:
    """Attach the handler to every LangChain run (opt out with ``VIEWPORT_EVALS_LANGCHAIN=false``). Idempotent."""
    global _installed  # noqa: PLW0603 - one registration per process
    os.environ.setdefault(ENV_VAR, "true")  # an explicit "false" stays
    if _installed:
        return
    register_configure_hook(_hook_var, True, ViewportCallbackHandler, ENV_VAR)
    _installed = True


# ---------------------------------------------------------------- scripted model for tests


class ScriptedChatModel(BaseChatModel):
    """A LangChain chat model that plays a ``Script``: tool calls become ``AIMessage.tool_calls`` with
    ``usage_metadata``; ``bind_tools`` works, so ``create_react_agent`` and custom graphs run unchanged."""

    model_config = ConfigDict(arbitrary_types_allowed=True)
    script: Any
    model_name: str = "fake-model"

    @property
    def _llm_type(self) -> str:
        return "viewport-scripted"

    def bind_tools(self, tools: Sequence[Any], **kwargs: Any) -> Any:
        return self.bind(tools=list(tools), **kwargs)

    def _generate(
        self, messages: list[BaseMessage], stop: list[str] | None = None, run_manager: Any = None, **kwargs: Any
    ) -> ChatResult:
        from .testing import ScriptRequest  # noqa: PLC0415 - testing imports adapters lazily

        script: Script = self.script
        names = [
            str(getattr(t, "name", None) or obj(t).get("name") or obj(obj(t).get("function")).get("name"))
            for t in arr(kwargs.get("tools"))
        ]
        turn = script.next(ScriptRequest(messages=list(messages), tools=names, model=self.model_name, raw=messages))
        u = turn.usage
        read, write = u.get("cache_read_tokens", 0), u.get("cache_write_tokens", 0)
        usage: Any = {
            "input_tokens": u["input_tokens"],
            "output_tokens": u["output_tokens"],
            "total_tokens": u["input_tokens"] + u["output_tokens"],
            "input_token_details": {"cache_read": read, "cache_creation": write},
        }
        tool_calls: list[Any] = []
        invalid: list[Any] = []
        for c in turn.calls:
            if c.raw is not None:
                invalid.append(
                    {"type": "invalid_tool_call", "name": c.name, "args": c.raw, "id": c.id, "error": "invalid JSON"}
                )
            else:
                tool_calls.append({"type": "tool_call", "name": c.name, "args": c.args, "id": c.id})
        message = AIMessage(
            content=turn.text,
            id=turn.response_id,
            tool_calls=tool_calls,
            invalid_tool_calls=invalid,
            usage_metadata=usage,
            response_metadata={"model_name": turn.model, "finish_reason": turn.finish_reason},
        )
        return ChatResult(generations=[ChatGeneration(message=message)])
