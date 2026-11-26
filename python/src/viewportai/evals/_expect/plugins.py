"""Assertion plugins for YAML ``use:``: a registry by name, filled with ``@assertion("name")``."""

from __future__ import annotations

import inspect
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, TypeAlias, TypeVar, get_type_hints

from pydantic import BaseModel, ValidationError

from .._errors import ViewportEvalsError


@dataclass(frozen=True, slots=True)
class Outcome:
    """What an assertion plugin returns when a bool is not enough."""

    passed: bool
    message: str | None = None
    score: float | None = None

    def __bool__(self) -> bool:
        return self.passed


# Real objects, not strings: a string inside the alias would be evaluated in the module of whoever annotates with it
# (pydantic-evals introspects ViewportExpect's fields), where the name does not exist.
PluginOutcome: TypeAlias = bool | Outcome
AssertionPlugin: TypeAlias = Callable[..., PluginOutcome | Awaitable[PluginOutcome]]
"""``(trajectory, options) -> bool | Outcome`` (sync or async). ``trajectory`` is a core ``Trajectory``."""

F = TypeVar("F", bound=Callable[..., Any])

_REGISTRY: dict[str, AssertionPlugin] = {}


def assertion(name: str) -> Callable[[F], F]:
    """Register an assertion plugin for YAML ``use: [name]``. A pydantic model annotation on the second parameter
    validates the options::

        @assertion("max-words")
        def max_words(t: Trajectory, options: MaxWords) -> Outcome: ...
    """

    def register(fn: F) -> F:
        _REGISTRY[name] = _with_options(fn)
        return fn

    return register


def registered_assertions() -> Mapping[str, AssertionPlugin]:
    return dict(_REGISTRY)


def _options_model(fn: Callable[..., Any]) -> type[BaseModel] | None:
    try:
        params = list(inspect.signature(fn).parameters.values())
        hints = get_type_hints(fn)
    except (TypeError, ValueError, NameError):
        return None
    if len(params) < 2:
        return None
    ann = hints.get(params[1].name)
    return ann if isinstance(ann, type) and issubclass(ann, BaseModel) else None


def _with_options(fn: Callable[..., Any]) -> AssertionPlugin:
    model = _options_model(fn)
    if model is None:
        return fn

    def call(trajectory: object, options: object) -> Any:
        try:
            parsed = model.model_validate(options if options is not None else {})
        except ValidationError as err:
            text = "; ".join(
                f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" if e["loc"] else e["msg"] for e in err.errors()
            )
            raise ViewportEvalsError("evals.plugin_options_invalid", f"invalid options: {text}") from err
        return fn(trajectory, parsed)

    return call
