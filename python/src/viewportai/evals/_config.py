"""Configuration: ``[tool.viewport.evals]`` in pyproject.toml. Precedence: explicit arguments >
environment (``VIEWPORT_EVALS_*``) > config file > defaults."""

from __future__ import annotations

import importlib
import inspect
import os
import sys
import tomllib
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, TypeAlias, cast, get_args

from viewportai.core import Judge

from ._errors import ConfigError
from ._expect.plugins import AssertionPlugin, registered_assertions
from ._pricing import ModelPrice, PriceTable, merge_prices
from ._util import did_you_mean
from ._world import World, WorldInstance
from .worlds import PACKS

DEFAULT_RESULTS_DIR = ".viewport/evals/runs"
"""Where runs are written for the viewer, relative to the project root."""

Mode = Literal["auto", "replay", "record", "rescore", "live"]
MODES: tuple[Mode, ...] = get_args(Mode)


@dataclass(slots=True)
class ChatMessage:
    role: Literal["system", "user", "assistant"]
    content: str


@dataclass(slots=True)
class CaseInput:
    """What a registered agent receives for one turn of a case.

    An agent gets a ``CaseInput`` unless its first parameter is annotated ``str`` (then it gets the prompt). An
    unannotated one-argument callable gets a ``CaseInput``, as in TypeScript: the annotation is the explicit opt-in,
    and ``str(case_input)`` is the prompt, so a prompt-only agent that formats its input still reads naturally."""

    prompt: str
    """The newest user message."""
    history: list[dict[str, str]]
    """Every message so far, ending with the newest user message (prior agent outputs are assistant messages)."""
    context: dict[str, Any]
    """``input.context`` from the case, untouched."""
    session: dict[str, Any]
    """Mutable state that persists across the turns of one run."""
    case_id: str
    turn: int
    """0-based conversation turn."""
    worlds: dict[str, WorldInstance] = field(default_factory=dict[str, WorldInstance])
    """The case's simulated worlds by their name under ``world:``: fresh instances per run, the same across turns.
    Give ``worlds["shop"].tools`` to the agent."""
    event: dict[str, Any] | None = None
    """What started this episode in an ``input.script`` case: ``{"type": "user", "content": ...}``, an approval
    (``{"type": "approval", "status": ...}``) or the step's own typed event. ``None`` outside scripts."""
    episode: int = 0
    """0-based index of the ``input.script`` step this call runs (events carry ``episode_id: "ep_<episode>"``)."""
    model: str | None = None
    """The model this run qualifies (``run --model a,b`` / ``models:``): call it with this model. ``None`` outside a
    model matrix, so the agent keeps its default."""

    def __str__(self) -> str:
        return self.prompt


Agent: TypeAlias = Callable[..., "Any | Awaitable[Any]"]
"""Runs one turn and returns the output. Takes a ``CaseInput`` (also when unannotated), or the prompt when its first
parameter is annotated ``str``."""


@dataclass(slots=True)
class ReplayOptions:
    hosts: Sequence[str] = ()
    """Extra hosts to record and replay, beyond the model providers."""
    allow_hosts: Sequence[str] = ()
    """Hosts strict replay lets through: your own tool services, a local database. Everything else without a
    recording fails the case with ``evals.replay_blocked``, loopback included (``localhost`` also covers
    127.0.0.0/8 and ::1)."""
    ignore: Sequence[str] = ()
    """Dotted request-body paths to ignore when matching."""
    redact: Callable[[Any], Any] | None = None
    """Runs on every exchange before it is written, after the built-in secret masks."""
    redact_trajectory: Callable[[dict[str, Any]], dict[str, Any]] | None = None
    """Runs on every trajectory before it is written to a fixture, after the built-in secret masks."""


@dataclass(slots=True)
class EvalsConfig:
    """Resolved settings. Build with ``resolve_config`` or ``load_config``."""

    agents: Mapping[str, Agent] = field(default_factory=dict[str, Agent])
    default_agent: Agent | None = None
    cases: list[str] = field(default_factory=lambda: ["evals/**/*.yaml"])
    prices: PriceTable = field(default_factory=merge_prices)
    assertions: Mapping[str, AssertionPlugin] = field(default_factory=dict[str, AssertionPlugin])
    judges: Mapping[str, Judge] = field(default_factory=dict[str, Judge])
    fixtures_dir: str | None = None
    concurrency: int = 4
    replay: ReplayOptions = field(default_factory=ReplayOptions)
    instrument: bool | list[str] = True
    accept_headroom: float = 0.2
    mode: Mode | None = None
    mode_source: Literal["env", "file"] | None = None
    """Where ``mode`` came from: the environment, or the config file (or ``resolve_config`` arguments)."""
    ci_override: bool = False
    """Let ``mode`` apply under CI even when it calls models (auto, record, live). Prints a warning on every such
    run. Without it, CI ignores such a mode with a warning and runs replay."""
    results_dir: str = ""
    """Absolute path of the results directory the viewer reads. Default ``<root>/.viewport/evals/runs``."""
    models: list[str] = field(default_factory=list[str])
    """The model qualification matrix (``run --model a,b``, ``VIEWPORT_EVALS_MODELS``): every case runs once per model,
    with ``CaseInput.model`` set, one verdict per model. Empty: one run with no model."""
    worlds: Mapping[str, World] = field(default_factory=dict[str, World])
    """Worlds for YAML ``world: { <name>: { use: <key> } }``. The packs (crm, calendar, payments, inbox) resolve too."""
    collect: bool | list[str] = True
    """Which YAML case files the pytest plugin collects: ``True`` (the ``cases`` globs), ``False`` (none: run them with
    the CLI or ``run_cases`` instead, for hosts whose cases need setup pytest does not do), or a narrower list of
    globs. The CLI and ``run_cases`` are unaffected."""
    root_dir: str = field(default_factory=os.getcwd)
    path: str | None = None


def _env_list(s: str) -> list[str]:
    return [x.strip() for x in s.split(",") if x.strip()]


def config_from_env(env: Mapping[str, str]) -> dict[str, Any]:
    """The settings the environment provides. Invalid values raise ``ConfigError`` naming the variable."""
    out: dict[str, Any] = {}

    def get(k: str) -> str | None:
        v = env.get(f"VIEWPORT_EVALS_{k}")
        return None if v is None or not v.strip() else v.strip()

    mode = get("MODE")
    if mode is not None:
        if mode not in MODES:
            raise ConfigError("evals.config_invalid", f"VIEWPORT_EVALS_MODE must be one of {', '.join(MODES)}")
        out["mode"] = mode
    conc = get("CONCURRENCY")
    if conc is not None:
        if not conc.isdigit() or int(conc) < 1:
            raise ConfigError("evals.config_invalid", "VIEWPORT_EVALS_CONCURRENCY must be a positive integer")
        out["concurrency"] = int(conc)
    cases = get("CASES")
    if cases is not None:
        out["cases"] = _env_list(cases)
    models = get("MODELS")
    if models is not None:
        out["models"] = _env_list(models)
    rd = get("RESULTS_DIR")
    if rd is not None:
        out["results_dir"] = rd
    fd = get("FIXTURES_DIR")
    if fd is not None:
        out["fixtures_dir"] = fd
    inst = get("INSTRUMENT")
    if inst is not None:
        low = inst.lower()
        out["instrument"] = True if low in ("true", "1") else False if low in ("false", "0") else _env_list(inst)
    return out


def import_object(spec: str) -> Any:
    """``"app.agents:support.run"`` -> the object."""
    module, _, attr = spec.partition(":")
    if not module or not attr:
        raise ConfigError("evals.config_invalid", f'expected "module:attribute", got "{spec}"')
    try:
        obj: Any = importlib.import_module(module)
    except ImportError as err:
        raise ConfigError("evals.config_invalid", f'cannot import "{module}" for "{spec}": {err}') from err
    for part in attr.split("."):
        try:
            obj = getattr(obj, part)
        except AttributeError as err:
            raise ConfigError("evals.config_invalid", f'"{spec}": no attribute "{part}"') from err
    return obj


_AGENTS: dict[str, Agent] = {}


def agent(fn_or_name: Any = None, /) -> Any:
    """Register an agent for YAML cases: ``@agent`` (the default agent) or ``@agent("support")`` (named)."""

    def register(fn: Agent, name: str = "default") -> Agent:
        _AGENTS[name] = fn
        return fn

    if callable(fn_or_name):
        return register(fn_or_name)

    def named(fn: Agent) -> Agent:
        return register(fn, fn_or_name or "default")

    return named


def registered_agents() -> Mapping[str, Agent]:
    return dict(_AGENTS)


_FILE_KEYS = (
    "agent", "agents", "cases", "pricing", "assertions", "judges", "fixtures_dir", "concurrency", "replay",
    "instrument", "accept_headroom", "mode", "ci_override", "worlds", "results_dir", "models", "collect",
)  # fmt: skip


def resolve_config(
    *,
    agent: Agent | str | None = None,
    agents: Mapping[str, Agent | str] | None = None,
    cases: str | Sequence[str] | None = None,
    pricing: Mapping[str, ModelPrice] | None = None,
    assertions: Mapping[str, AssertionPlugin] | None = None,
    judges: Mapping[str, Judge] | None = None,
    fixtures_dir: str | None = None,
    concurrency: int | None = None,
    replay: ReplayOptions | Mapping[str, Any] | None = None,
    instrument: bool | Sequence[str] | None = None,
    accept_headroom: float | None = None,
    mode: Mode | None = None,
    ci_override: bool | None = None,
    worlds: Mapping[str, World | str] | None = None,
    results_dir: str | None = None,
    models: Sequence[str] | None = None,
    collect: bool | str | Sequence[str] | None = None,
    root_dir: str | None = None,
    path: str | None = None,
    env: Mapping[str, str] | None = None,
) -> EvalsConfig:
    """Build an ``EvalsConfig``. ``"module:attr"`` strings are imported. ``env`` values override the arguments."""
    root = root_dir or os.getcwd()
    from_env = config_from_env(env or {})

    def load(a: Agent | str) -> Agent:
        obj = import_object(a) if isinstance(a, str) else a
        if not callable(obj):
            raise ConfigError("evals.config_invalid", f"agent {a!r} is not callable")
        return cast("Agent", obj)

    def load_world(key: str, w: World | str) -> World:
        obj = import_object(w) if isinstance(w, str) else w
        if not isinstance(obj, World):
            raise ConfigError("evals.config_invalid", f"world {key!r} is not a World (make one with world(...))")
        return obj

    if ci_override is not None and not isinstance(ci_override, bool):  # pyright: ignore[reportUnnecessaryIsInstance]
        raise ConfigError("evals.config_invalid", "ci_override must be true or false")
    case_globs = from_env.get("cases", cases)
    rep = replay if isinstance(replay, ReplayOptions) else ReplayOptions(**dict(replay or {}))
    named = {k: v for k, v in _AGENTS.items() if k != "default"}
    default = agent if agent is not None else _AGENTS.get("default")
    cfg = EvalsConfig(
        agents={**named, **{k: load(v) for k, v in (agents or {}).items()}},
        default_agent=load(default) if default is not None else None,
        cases=["evals/**/*.yaml"]
        if case_globs is None
        else [case_globs]
        if isinstance(case_globs, str)
        else list(case_globs),
        prices=merge_prices(pricing),
        assertions={**registered_assertions(), **(assertions or {})},
        judges=dict(judges or {}),
        concurrency=from_env.get("concurrency", concurrency or 4),
        replay=rep,
        instrument=from_env.get(
            "instrument",
            True if instrument is None else instrument if isinstance(instrument, bool) else list(instrument),
        ),
        accept_headroom=0.2 if accept_headroom is None else accept_headroom,
        mode=from_env.get("mode", mode),
        mode_source="env" if "mode" in from_env else "file" if mode is not None else None,
        ci_override=bool(ci_override),
        worlds={k: load_world(k, v) for k, v in (worlds or {}).items()},
        models=_models(from_env.get("models", models)),
        collect=_collect(collect),
        root_dir=root,
        path=path,
    )
    if "results_dir" in from_env:
        cfg.results_dir = os.path.abspath(from_env["results_dir"])
    else:
        cfg.results_dir = os.path.normpath(os.path.join(root, results_dir or DEFAULT_RESULTS_DIR))
    if "fixtures_dir" in from_env:
        cfg.fixtures_dir = os.path.abspath(from_env["fixtures_dir"])
    elif fixtures_dir is not None:
        cfg.fixtures_dir = os.path.join(root, fixtures_dir)
    return cfg


def _collect(collect: bool | str | Sequence[str] | None) -> bool | list[str]:
    if collect is None:
        return True
    if isinstance(collect, bool):
        return collect
    items: list[object] = (
        [collect] if isinstance(collect, str) else list(collect) if isinstance(collect, list | tuple) else [None]  # pyright: ignore[reportUnnecessaryIsInstance]
    )
    if not all(isinstance(g, str) and g.strip() for g in items):
        raise ConfigError("evals.config_invalid", "collect must be true, false or a list of globs")
    return [cast("str", g).strip() for g in items]


def _models(models: Sequence[str] | None) -> list[str]:
    if models is None:
        return []
    items: list[object] = [models] if isinstance(models, str) else list(models)
    if isinstance(models, str) or not all(isinstance(m, str) and m.strip() for m in items):
        raise ConfigError("evals.config_invalid", "models must be a list of model names")
    return list(dict.fromkeys(cast("str", m).strip() for m in items))


def find_pyproject(start: str | None = None) -> Path | None:
    here = Path(start or os.getcwd()).resolve()
    for d in (here, *here.parents):
        p = d / "pyproject.toml"
        if p.is_file():
            return p
    return None


def load_config(*, cwd: str | None = None, env: Mapping[str, str] | None = None, **overrides: Any) -> EvalsConfig:
    """Read ``[tool.viewport.evals]`` from the nearest pyproject.toml, apply the environment, then ``overrides``."""
    path = find_pyproject(cwd)
    table: dict[str, Any] = {}
    root = cwd or os.getcwd()
    if path is not None:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
        table = dict(data.get("tool", {}).get("viewport", {}).get("evals", {}))
        root = str(path.parent)
        if root not in sys.path:
            sys.path.insert(0, root)  # so "module:attr" agents import from the project, like pytest's rootdir
        unknown = [k for k in table if k not in _FILE_KEYS]
        if unknown:
            k = unknown[0]
            hint = did_you_mean(k, _FILE_KEYS)
            raise ConfigError(
                "evals.config_invalid",
                f"{path}: [tool.viewport.evals] {k}: unknown option" + (f'. Did you mean "{hint}"?' if hint else ""),
            )
    args: dict[str, Any] = {**table, **{k: v for k, v in overrides.items() if v is not None}}
    return resolve_config(
        **args, root_dir=root, path=str(path) if path else None, env=dict(os.environ) if env is None else env
    )


def resolve_agent(name: str | None, config: EvalsConfig) -> tuple[str, Agent]:
    """Pick the agent for a case."""
    if name is not None:
        a = config.agents.get(name)
        if a is None:
            known = list(config.agents)
            hint = did_you_mean(name, known)
            raise ConfigError(
                "evals.agent_not_found",
                f'unknown agent "{name}"; registered: {", ".join(known) if known else "(none)"}'
                + (f'. Did you mean "{hint}"?' if hint else ""),
            )
        return name, a
    if config.default_agent is not None:
        return "default", config.default_agent
    names = list(config.agents)
    if len(names) == 1:
        return names[0], config.agents[names[0]]
    raise ConfigError(
        "evals.agent_not_found",
        "no agent is registered: set `agent` in [tool.viewport.evals]"
        if not names
        else f"the case names no agent and several are registered ({', '.join(names)}); add `agent:` to the case",
    )


def resolve_world(key: str, config: EvalsConfig) -> World:
    """The world ``use: <key>`` names: a configured one, else a pack."""
    w = config.worlds.get(key) or PACKS.get(key)
    if w is not None:
        return w
    known = sorted({*config.worlds, *PACKS})
    hint = did_you_mean(key, known)
    raise ConfigError(
        "evals.world_not_found",
        f'unknown world "{key}"; registered: {", ".join(known)}' + (f'. Did you mean "{hint}"?' if hint else ""),
    )


def wants_prompt(agent: Agent) -> bool:
    """True when the agent's first parameter is annotated ``str``: it gets the prompt instead of a CaseInput."""
    try:
        params = list(inspect.signature(agent).parameters.values())
    except (TypeError, ValueError):
        return False
    if not params:
        return False
    ann = params[0].annotation
    return ann is str or ann == "str"
