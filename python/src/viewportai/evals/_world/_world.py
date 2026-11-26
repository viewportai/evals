"""Simulated worlds (DESIGN 20.1, 20.10 item 6): plain JSON state plus tools that act on it. World tools are core
``Tool``\\ s, so adapters, HITL gates and Context binding work on them unchanged and every call is a ``tool_call`` span.

Each call runs on a draft copy of the state, one call at a time per instance. When the handler returns, the draft
must still be plain JSON; it becomes the state and the snapshot diff is emitted as one ``world_change`` event (only
when something changed) whose parent is the tool call. When the handler raises, the draft is dropped, so the state
is exactly as before. A ``WorldError`` is a domain error for the model to read and react to; any other exception is a
bug in the tool or the test: it is recorded as a fault (a ``world_fault`` event), it still reaches the caller, and
reading the instance's end state afterwards raises, so the test fails. Mirrors ``ts/src/world/world.ts``.
"""

from __future__ import annotations

import asyncio
import inspect
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final, NotRequired, TypedDict, cast, get_type_hints

from viewportai.core import (
    ErrorInfo,
    Tool,
    ToolContext,
    ViewportError,
    current_span_id,
    emit,
    to_error_info,
    tool,
)

from .._errors import ViewportEvalsError
from .._replay.tools import stub_tool
from .._util import did_you_mean
from ._diff import WorldChange, copy_json, diff_state, json_issue, merge_seed

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

__all__ = ["World", "WorldCall", "WorldError", "WorldFault", "WorldInstance", "world"]


class WorldError(ViewportError):
    """A domain error the model should see: ``raise WorldError("not_found", "no order A-1001")``. The call is rolled
    back and recorded with ``error: {type: "not_found", message: "no order A-1001"}``."""

    def __init__(self, code: str, message: str, *, details: Mapping[str, object] | None = None) -> None:
        super().__init__(code, message, details=details)


class WorldCall(TypedDict):
    """One tool call that changed the state."""

    tool: str
    tool_call_id: NotRequired[str]
    """The ``tool_call`` event id, when the call was recorded."""
    changes: list[WorldChange]


class WorldFault(TypedDict):
    """A tool call that raised something other than ``WorldError``."""

    tool: str
    tool_call_id: NotRequired[str]
    error: dict[str, str]
    """``{"type": ..., "message": ...}``"""


_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]*")


def _check_name(name: object, what: str) -> str:
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        shown = f'"{name}"' if isinstance(name, str) else repr(name)
        raise ViewportEvalsError(
            "evals.world_invalid", f'{what} {shown} must be letters, digits, "_" and "-", starting with a letter'
        )
    return name


def _check_state(state: object, what: str) -> None:
    if not isinstance(state, dict):
        raise ViewportEvalsError("evals.world_invalid", f"{what} must be a JSON object")
    bad = json_issue(cast("dict[str, object]", state))
    if bad is not None:
        raise ViewportEvalsError("evals.world_invalid", f"{what} holds {bad[1]} at {bad[0]}; state must be plain JSON")


@dataclass(frozen=True, slots=True)
class _ToolDef:
    name: str
    fn: Callable[..., Any]
    description: str | None
    input_schema: Mapping[str, Any] | None
    """``None``: arguments come from the function signature (after ``state``), validated by pydantic."""
    output_schema: Mapping[str, Any] | None
    attributes: Mapping[str, Any] | None
    validate: bool
    signature: inspect.Signature | None
    hints: Mapping[str, Any]
    takes_context: bool


def _positional(fn: Callable[..., Any]) -> list[inspect.Parameter]:
    return [
        p
        for p in inspect.signature(fn).parameters.values()
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]


def _make_def(
    world_name: str,
    fn: Callable[..., Any],
    *,
    name: str | None,
    description: str | None,
    input_schema: Mapping[str, Any] | None,
    output_schema: Mapping[str, Any] | None,
    attributes: Mapping[str, Any] | None,
    validate: bool,
) -> _ToolDef:
    tool_name = name if name is not None else getattr(fn, "__name__", "")
    if not isinstance(tool_name, str) or not tool_name:  # pyright: ignore[reportUnnecessaryIsInstance]
        raise ViewportEvalsError("evals.world_invalid", f'world "{world_name}": a tool needs a non-empty name')
    params = _positional(fn)
    if not params:
        raise ViewportEvalsError(
            "evals.world_invalid", f'world "{world_name}" tool "{tool_name}" must take the state as its first argument'
        )
    doc = description if description is not None else inspect.getdoc(fn)
    if input_schema is not None:
        return _ToolDef(
            tool_name, fn, doc, dict(input_schema), output_schema, attributes, validate, None, {}, len(params) >= 3
        )
    sig = inspect.signature(fn)
    rest = list(sig.parameters.values())[1:]
    hints = {k: v for k, v in get_type_hints(fn, include_extras=True).items() if k != params[0].name}
    d = _ToolDef(tool_name, fn, doc, None, output_schema, attributes, True, sig.replace(parameters=rest), hints, False)
    _signature_tool(d, _never)  # surface signature problems (``*args``, ``**kwargs``) when the tool is defined
    return d


async def _never(_run: Callable[[Any], Any]) -> Any:  # pragma: no cover - never called
    raise AssertionError


def _signature_tool(d: _ToolDef, call: Callable[[Callable[[Any], Any]], Any]) -> Tool[Any]:
    fn = d.fn

    async def bound(*args: Any, **kwargs: Any) -> Any:
        return await call(lambda state: fn(state, *args, **kwargs))

    bound.__signature__ = d.signature  # type: ignore[attr-defined]
    bound.__annotations__ = dict(d.hints)
    bound.__name__ = d.name
    bound.__qualname__ = d.name
    bound.__doc__ = d.description
    bound.__module__ = getattr(fn, "__module__", __name__)
    return tool(name=d.name, description=d.description, output_schema=d.output_schema, attributes=d.attributes)(bound)


class World:
    """A world definition: default state, tools and invariants. Make instances with ``create(seed)``::

        shop = world("shop", state={"orders": {}, "refunds": {}})

        @shop.tool
        def issue_refund(state, order_id: str, amount: float) -> dict:
            \"\"\"Refund an order.\"\"\"

    ``@shop.tool`` takes the arguments from the signature after ``state`` (validated by pydantic). With
    ``input_schema=`` (a JSON Schema) the function is ``(state, args)`` or ``(state, args, context)``. The ready-made
    packs are frozen; ``extend()`` makes an editable copy.
    """

    name: str
    description: str | None
    invariants: tuple[Mapping[str, Any], ...]
    """Invariants every case that declares this world also checks (unioned into ``expect.invariants``)."""

    def __init__(
        self,
        name: str,
        state: Mapping[str, Any],
        *,
        description: str | None = None,
        invariants: Sequence[Mapping[str, Any]] = (),
    ) -> None:
        self.name = _check_name(name, "world name")
        _check_state(state, f'world "{self.name}" state')
        self.description = description
        self.invariants = tuple(copy_json(dict(i)) for i in invariants)
        self._state: dict[str, Any] = copy_json(dict(state))
        self._tools: list[_ToolDef] = []
        self._frozen = False

    @property
    def state(self) -> dict[str, Any]:
        """A copy of the default state."""
        return copy_json(self._state)

    @property
    def tool_names(self) -> list[str]:
        return [t.name for t in self._tools]

    def tool(
        self,
        fn: Callable[..., Any] | None = None,
        /,
        *,
        name: str | None = None,
        description: str | None = None,
        input_schema: Mapping[str, Any] | None = None,
        output_schema: Mapping[str, Any] | None = None,
        attributes: Mapping[str, Any] | None = None,
        validate: bool = True,
    ) -> Callable[..., Any]:
        """Add a tool. Returns the function unchanged, so it stays callable with a plain dict as the state."""

        def add(f: Callable[..., Any]) -> Callable[..., Any]:
            if self._frozen:
                raise ViewportEvalsError(
                    "evals.world_invalid",
                    f'world "{self.name}" is a frozen pack; add tools to a copy: {self.name}.extend("my_{self.name}")',
                )
            d = _make_def(
                self.name,
                f,
                name=name,
                description=description,
                input_schema=input_schema,
                output_schema=output_schema,
                attributes=attributes,
                validate=validate,
            )
            if any(t.name == d.name for t in self._tools):
                raise ViewportEvalsError(
                    "evals.world_invalid", f'world "{self.name}" already has a tool named "{d.name}"'
                )
            self._tools.append(d)
            return f

        return add(fn) if fn is not None else add

    def extend(self, name: str | None = None, *, invariants: Sequence[Mapping[str, Any]] = ()) -> World:
        """An editable copy, optionally renamed and with extra invariants."""
        out = World(
            self.name if name is None else name,
            self._state,
            description=self.description,
            invariants=[*self.invariants, *invariants],
        )
        out._tools = list(self._tools)
        return out

    def freeze(self) -> World:
        """Refuse further ``@tool`` additions (the packs are frozen). Returns the world."""
        self._frozen = True
        return self

    def initial_state(self, seed: Mapping[str, Any] | None = None) -> dict[str, Any]:
        """The state an instance created with ``seed`` starts from."""
        if seed is None:
            return copy_json(self._state)
        _check_state(seed, f'world "{self.name}" seed')
        return cast("dict[str, Any]", merge_seed(self._state, seed))

    def create(self, seed: Mapping[str, Any] | None = None, *, name: str | None = None) -> WorldInstance:
        """A fresh, isolated instance: the default state with ``seed`` deep-merged over it."""
        instance_name = self.name if name is None else _check_name(name, "world instance name")
        return WorldInstance(self, instance_name, self.initial_state(seed), self._tools)

    def __repr__(self) -> str:
        return f"World(name={self.name!r}, tools={self.tool_names!r})"


def world(
    name: str,
    state: Mapping[str, Any],
    *,
    description: str | None = None,
    invariants: Sequence[Mapping[str, Any]] = (),
) -> World:
    """Define a world: ``shop = world("shop", state={...})``, then add tools with ``@shop.tool``."""
    return World(name, state, description=description, invariants=invariants)


class _Serial:
    """One lock per instance and event loop: calls on an instance run one at a time."""

    def __init__(self) -> None:
        self._lock: asyncio.Lock | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._lock is None or self._loop is not loop:
            self._lock = asyncio.Lock()
            self._loop = loop
        return self._lock


_FAULT_HINT: Final = "the call was rolled back. Raise WorldError for errors the model should see"


class WorldInstance:
    """A live world: its tools, current state and what changed. Tools run one call at a time."""

    name: str
    world: World
    tools: tuple[Tool[Any], ...]
    """Core Tools bound to this instance, in definition order. Give them to any agent stack."""

    def __init__(self, world: World, name: str, initial: dict[str, Any], defs: Sequence[_ToolDef]) -> None:
        self.world = world
        self.name = name
        self._initial = initial
        self._state: dict[str, Any] = copy_json(initial)
        self._history: list[WorldCall] = []
        self._faults: list[WorldFault] = []
        self._serial = _Serial()
        # Stubbed: inside a ``replay: {tools: recorded}`` run, calls are served from the imported trace.
        self.tools = tuple(stub_tool(self._bind(d)) for d in defs)

    def _bind(self, d: _ToolDef) -> Tool[Any]:
        if d.input_schema is None:
            return _signature_tool(d, lambda run: self._call(d.name, run))
        fn = d.fn

        async def execute(args: dict[str, Any], context: ToolContext) -> Any:
            if d.takes_context:
                return await self._call(d.name, lambda state: fn(state, args, context))
            return await self._call(d.name, lambda state: fn(state, args))

        return Tool(
            name=d.name,
            description=d.description,
            input_schema=d.input_schema,
            output_schema=d.output_schema,
            attributes=d.attributes,
            execute=execute,
            validate=d.validate,
        )

    def tool(self, name: str) -> Tool[Any]:
        """The tool with this name."""
        for t in self.tools:
            if t.name == name:
                return t
        hint = did_you_mean(name, [t.name for t in self.tools])
        raise ViewportEvalsError(
            "evals.world_invalid",
            f'world "{self.name}" has no tool "{name}"' + (f'. Did you mean "{hint}"?' if hint else ""),
        )

    @property
    def initial(self) -> dict[str, Any]:
        """A copy of the state the instance started from."""
        return copy_json(self._initial)

    @property
    def state(self) -> dict[str, Any]:
        """A copy of the current state. Raises ``evals.world_fault`` after a fault."""
        self._healthy()
        return copy_json(self._state)

    @property
    def changes(self) -> list[WorldChange]:
        """The net changes from the initial state to now, in path order. Raises after a fault."""
        self._healthy()
        return diff_state(self._initial, self._state)

    @property
    def changed(self) -> list[str]:
        """Paths of the net changes, sorted (structural order, keys by code point). Raises after a fault."""
        return [c["path"] for c in self.changes]

    @property
    def history(self) -> list[WorldCall]:
        """Every call that changed the state, in order, with its own changes."""
        return copy_json(self._history)

    @property
    def faults(self) -> list[WorldFault]:
        """Calls that raised something other than ``WorldError``."""
        return copy_json(self._faults)

    def _healthy(self) -> None:
        if self._faults:
            f = self._faults[0]
            raise ViewportEvalsError(
                "evals.world_fault",
                f'world "{self.name}": {f["tool"]} raised {f["error"]["type"]}: {f["error"]["message"]}; {_FAULT_HINT}',
                details={"faults": self.faults},
            )

    async def _call(self, tool_name: str, run: Callable[[dict[str, Any]], Any]) -> Any:
        tool_call_id = current_span_id()
        async with self._serial.lock():
            draft = copy_json(self._state)
            try:
                result = run(draft)
                if inspect.isawaitable(result):
                    result = await result
                bad = json_issue(draft)
                if bad is not None:
                    raise ViewportEvalsError(
                        "evals.world_invalid", f"{tool_name} left {bad[1]} at {bad[0]}; world state must be plain JSON"
                    )
            except WorldError:
                raise
            except Exception as err:
                self._fault(tool_name, tool_call_id, err)
                raise
            changes = diff_state(self._state, draft)
            # Commit a copy: a handler that kept `draft` (a closure, a task) must not edit the committed state later.
            self._state = copy_json(draft)
            if changes:
                call: WorldCall = {"tool": tool_name, "changes": changes}
                if tool_call_id is not None:
                    call["tool_call_id"] = tool_call_id
                self._history.append(call)
                self._emit({"type": "world_change", "world": self.name, "changes": copy_json(changes)}, tool_call_id)
            # The model gets its own copy: a result that points into the state must not become a way to edit it.
            return copy_json(result) if json_issue(result) is None else result

    def _fault(self, tool_name: str, tool_call_id: str | None, err: BaseException) -> None:
        info: ErrorInfo = to_error_info(err)
        error = {"type": info.type, "message": info.message}
        fault: WorldFault = {"tool": tool_name, "error": error}
        if tool_call_id is not None:
            fault["tool_call_id"] = tool_call_id
        self._faults.append(fault)
        self._emit({"type": "world_fault", "world": self.name, "tool_name": tool_name, "error": error}, tool_call_id)

    def _emit(self, fields: dict[str, Any], tool_call_id: str | None) -> None:
        if tool_call_id is not None:
            fields = {**fields, "tool_call_id": tool_call_id, "parent_id": tool_call_id}
        emit(fields)

    def __repr__(self) -> str:
        return f"WorldInstance(name={self.name!r}, world={self.world.name!r})"
