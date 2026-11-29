"""Viewport Evals: declarative trajectory tests for AI agents.

Check what an agent did (tools, arguments, round trips, cost, approvals) in code with ``trace()`` or in YAML cases.
Model traffic is recorded once and replayed offline, so tests are keyless and deterministic.
"""

from viewportai.core import JudgeRequest, JudgeVerdict, Trajectory, emit, tool, tool_server

from ._case.files import CaseFileWarning, find_case_files, is_case_document, load_cases
from ._case.load import Case, LoadedCase, parse_case_file
from ._config import CaseInput, EvalsConfig, Mode, ReplayOptions, agent, load_config, resolve_config
from ._diff import TrajectoryDiff, format_diff, trajectory_diff
from ._errors import CaseLoadError, ConfigError, FixtureError, InvariantLoadError, ViewportEvalsError
from ._expect.evaluate import EvalContext, aevaluate, evaluate
from ._expect.plugins import Outcome, assertion
from ._fixture import FileFixtureStore, Fixture, FixtureStore, MemoryFixtureStore
from ._generated import VERSION
from ._import import ImportedTrace, import_traces, parse_traces, redact_trajectory, sample_traces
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
from ._matrix import model_summary, models_table
from ._pricing import DEFAULT_PRICES, ModelPrice
from ._replay.tools import RecordedTools
from ._run.runner import Report, RunOptions, Verdict, arun_case, arun_cases, run_case, run_cases
from ._trace import Check, Trace, TraceUsage, trace, trace_fixture
from ._world import World, WorldCall, WorldChange, WorldError, WorldFault, WorldInstance, world
from .clock import ClockPatch, SimulatedClock, current_simulated_clock, simulated_clock
from .judges import fake_judge, llm_judge
from .simulate import Conversation, converse

__version__ = VERSION

__all__ = [
    "DEFAULT_PRICES",
    "Case",
    "CaseFileWarning",
    "CaseInput",
    "CaseLoadError",
    "Check",
    "ClockPatch",
    "ConfigError",
    "Conversation",
    "EvalContext",
    "EvalsConfig",
    "FileFixtureStore",
    "Fixture",
    "FixtureError",
    "FixtureStore",
    "ImportedTrace",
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
    "RecordedTools",
    "ReplayOptions",
    "Report",
    "RunOptions",
    "SimulatedClock",
    "Trace",
    "TraceUsage",
    "Trajectory",
    "TrajectoryDiff",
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
    "converse",
    "current_simulated_clock",
    "emit",
    "ends_with",
    "equals",
    "evaluate",
    "exists",
    "fake_judge",
    "fields",
    "find_case_files",
    "format_diff",
    "gt",
    "gte",
    "icontains",
    "import_traces",
    "instrument",
    "is_",
    "is_case_document",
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
    "model_summary",
    "models_table",
    "not_",
    "not_contains",
    "parse_case_file",
    "parse_invariants_file",
    "parse_traces",
    "redact_trajectory",
    "regex",
    "resolve_config",
    "run_case",
    "run_cases",
    "sample_traces",
    "simulated_clock",
    "starts_with",
    "tool",
    "tool_server",
    "trace",
    "trace_fixture",
    "trajectory_diff",
    "violations",
    "world",
]
