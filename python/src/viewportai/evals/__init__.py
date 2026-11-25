"""Viewport Evals: declarative trajectory tests for AI agents.

Check what an agent did (tools, arguments, round trips, cost, approvals) in code with ``trace()`` or in YAML cases.
Model traffic is recorded once and replayed offline, so tests are keyless and deterministic.
"""

from viewportai.core import JudgeRequest, JudgeVerdict, Trajectory

from ._case.files import find_case_files, load_cases
from ._case.load import Case, LoadedCase, parse_case_file
from ._config import CaseInput, EvalsConfig, Mode, agent, load_config, resolve_config
from ._errors import CaseLoadError, ConfigError, FixtureError, InvariantLoadError, ViewportEvalsError
from ._expect.evaluate import EvalContext, aevaluate, evaluate
from ._expect.plugins import Outcome, assertion
from ._fixture import FileFixtureStore, Fixture, FixtureStore, MemoryFixtureStore
from ._generated import VERSION
from ._instrument import instrument
from ._invariants import Invariant, InvariantWarning, Violation, load_invariants, parse_invariants_file, violations
from ._matchers import (
    all_of,
    any_of,
    contains,
    ends_with,
    equals,
    exists,
    fields,
    gt,
    gte,
    icontains,
    is_,
    json_schema,
    jsonpath,
    judge,
    len_,
    lt,
    lte,
    not_,
    not_contains,
    regex,
    starts_with,
)
from ._pricing import DEFAULT_PRICES, ModelPrice
from ._run.runner import Report, RunOptions, Verdict, arun_case, arun_cases, run_case, run_cases
from ._trace import Check, Trace, TraceUsage, trace, trace_fixture
from ._world import World, WorldCall, WorldChange, WorldError, WorldFault, WorldInstance, world
from .clock import ClockPatch, SimulatedClock, current_simulated_clock, simulated_clock
from .judges import fake_judge, llm_judge

__version__ = VERSION

__all__ = [
    "DEFAULT_PRICES",
    "Case",
    "CaseInput",
    "CaseLoadError",
    "Check",
    "ClockPatch",
    "ConfigError",
    "EvalContext",
    "EvalsConfig",
    "FileFixtureStore",
    "Fixture",
    "FixtureError",
    "FixtureStore",
    "Invariant",
    "InvariantLoadError",
    "InvariantWarning",
    "JudgeRequest",
    "JudgeVerdict",
    "LoadedCase",
    "MemoryFixtureStore",
    "Mode",
    "ModelPrice",
    "Outcome",
    "Report",
    "RunOptions",
    "SimulatedClock",
    "Trace",
    "TraceUsage",
    "Trajectory",
    "Verdict",
    "ViewportEvalsError",
    "Violation",
    "World",
    "WorldCall",
    "WorldChange",
    "WorldError",
    "WorldFault",
    "WorldInstance",
    "__version__",
    "aevaluate",
    "agent",
    "all_of",
    "any_of",
    "arun_case",
    "arun_cases",
    "assertion",
    "contains",
    "current_simulated_clock",
    "ends_with",
    "equals",
    "evaluate",
    "exists",
    "fake_judge",
    "fields",
    "find_case_files",
    "gt",
    "gte",
    "icontains",
    "instrument",
    "is_",
    "json_schema",
    "jsonpath",
    "judge",
    "len_",
    "llm_judge",
    "load_cases",
    "load_config",
    "load_invariants",
    "lt",
    "lte",
    "not_",
    "not_contains",
    "parse_case_file",
    "parse_invariants_file",
    "regex",
    "resolve_config",
    "run_case",
    "run_cases",
    "simulated_clock",
    "starts_with",
    "trace",
    "trace_fixture",
    "violations",
    "world",
]
