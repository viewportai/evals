"""Every callable and schema the package hands to a framework resolves its annotations at runtime.

Frameworks read annotations: LangChain and pydantic build schemas from them, pytest and the OpenAI Agents SDK
introspect hooks, and on Python 3.14 (PEP 649) ``functools.update_wrapper`` instances fall through to class
annotations. Under ``from __future__ import annotations`` a name imported only under ``TYPE_CHECKING`` turns into a
NameError the first time a framework asks. This guard asks first: ``typing.get_type_hints`` and
``inspect.signature(eval_str=True)`` on everything the public modules hand out (bound ``__call__`` for objects), and
``model_json_schema()`` on the pydantic models.
"""

from __future__ import annotations

import contextlib
import importlib
import inspect
import typing
from collections.abc import Callable, Iterator
from typing import Any, cast

import pytest
from pydantic import PydanticUserError

# The modules whose callables and schemas frameworks introspect: adapters and wrappers, the pytest plugin, the
# Pydantic Evals bridge, OpenTelemetry processors, and the testing targets and fake tools.
MODULES = (
    "viewportai.evals.anthropic",
    "viewportai.evals.openai",
    "viewportai.evals.langgraph",
    "viewportai.evals.openai_agents",
    "viewportai.evals.claude_agent_sdk",
    "viewportai.evals.otel",
    "viewportai.evals.pytest_plugin",
    "viewportai.evals.pydantic_evals",
    "viewportai.evals.testing",
    "viewportai.evals.simulate",
)


def _unwrap(obj: object) -> object:
    """A pytest fixture or hook implementation as the function it wraps."""
    get = getattr(obj, "_get_wrapped_function", None)
    if callable(get):
        return get()
    return getattr(obj, "__wrapped__", obj)


def _own_functions(cls: type) -> Iterator[tuple[str, Callable[..., Any]]]:
    for name, raw in vars(cls).items():
        member: object = raw
        fn = cast("object", getattr(member, "__func__", member))
        if inspect.isfunction(fn):
            yield f"{cls.__qualname__}.{name}", fn
        elif isinstance(member, property) and member.fget is not None:
            yield f"{cls.__qualname__}.{name}", member.fget


def _handed_out() -> Iterator[tuple[str, object]]:
    seen: set[int] = set()
    for module_name in MODULES:
        module = importlib.import_module(module_name)
        names = getattr(module, "__all__", None) or [n for n in vars(module) if not n.startswith("_")]
        for name in names:
            obj = _unwrap(getattr(module, name))
            owner = getattr(obj, "__module__", "") or ""
            if id(obj) in seen or owner != module_name:
                continue
            seen.add(id(obj))
            label = f"{module_name}.{name}"
            if inspect.isclass(obj):
                yield label, obj
                for fn_label, fn in _own_functions(obj):
                    yield f"{module_name}.{fn_label}", fn
            elif callable(obj):
                yield label, obj


def _instances() -> Iterator[tuple[str, object]]:
    """Objects the package builds and hands to frameworks: scripted models, handlers, processors, fake tools."""
    from viewportai.evals.langgraph import ViewportCallbackHandler
    from viewportai.evals.openai_agents import ViewportProcessor
    from viewportai.evals.testing import fake_tool, reply, script

    s = script(reply("ok"))
    yield "script().langgraph()", s.langgraph()
    yield "script().openai_agents()", s.openai_agents()
    yield "ViewportCallbackHandler()", ViewportCallbackHandler()
    yield "ViewportProcessor()", ViewportProcessor()
    tool = fake_tool("lookup", returns={"ok": True})
    yield "fake_tool()", tool
    yield "fake_tool().execute", tool.execute


CASES = [*_handed_out(), *_instances()]


def _check_routine(fn: object) -> None:
    typing.get_type_hints(fn)
    with contextlib.suppress(ValueError):  # a builtin without a signature
        inspect.signature(fn, eval_str=True)  # pyright: ignore[reportArgumentType]


def _check_class(cls: type) -> None:
    typing.get_type_hints(cls)
    schema = getattr(cls, "model_json_schema", None)
    if callable(schema):
        with contextlib.suppress(PydanticUserError):  # non-JSON fields (a callable, a client); hints resolved above
            schema()


@pytest.mark.parametrize(("label", "obj"), CASES, ids=[label for label, _ in CASES])
def test_annotations_resolve(label: str, obj: object) -> None:
    if inspect.isclass(obj):
        _check_class(obj)
    elif inspect.isroutine(obj):
        _check_routine(obj)
    else:
        # An object handed to a framework: its class, the bound __call__, and its own public methods.
        cls = type(obj)
        if cls.__module__.startswith("viewportai.evals"):
            _check_class(cls)
        for name, _ in _own_functions(cls):
            if not name.rsplit(".", 1)[1].startswith("_") or name.endswith(".__call__"):
                _check_routine(getattr(obj, name.rsplit(".", 1)[1]))
    assert label
