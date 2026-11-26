"""Viewport expectations inside Pydantic Evals: ``ViewportExpect`` is a Pydantic Evals ``Evaluator`` that runs a YAML
``expect`` block (tools, arguments, budgets, invariants, output, plugins) against a case's run.

```python
from pydantic_evals import Case, Dataset
from viewportai.evals import trace
from viewportai.evals.pydantic_evals import ViewportExpect

async def task(prompt: str):
    async with trace() as t:
        t.output = await support_agent(prompt)
    return t  # the trajectory: tool calls, model calls, cost

dataset = Dataset(
    cases=[Case(name="refund", inputs="My kettle arrived cracked")],
    evaluators=[ViewportExpect({"tools": ["lookup_order", "issue_refund"], "budget": {"cost_usd": 0.02}})],
)
report = await dataset.evaluate(task)
```

The run is the task's output when it is a ``Trace`` or a trajectory (a mapping with ``events``), else
``metadata["viewport_trajectory"]``, else just the output (only ``output`` expectations can hold then). Each Viewport
assertion becomes one named Pydantic Evals result (``tools.called``, ``budget.cost_usd``, ...) with the assertion's
message as its reason. Needs ``pydantic-evals``.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, cast

from pydantic_evals.evaluators import EvaluationReason, Evaluator, EvaluatorContext
from viewportai.core import SpecError

from ._case.validate import expect_issues
from ._expect.evaluate import EvalContext, aevaluate
from ._expect.plugins import AssertionPlugin, registered_assertions
from ._pricing import merge_prices

__all__ = ["ViewportExpect", "trajectory_of"]


def trajectory_of(output: object, metadata: object = None) -> dict[str, Any]:
    """The run to check: a ``Trace``, a trajectory mapping, ``metadata["viewport_trajectory"]``, or the bare output."""
    to_json = getattr(output, "to_json", None)
    if callable(to_json):
        return cast("dict[str, Any]", to_json())
    if isinstance(output, Mapping) and isinstance(cast("Mapping[str, object]", output).get("events"), list):
        return dict(cast("Mapping[str, Any]", output))
    if isinstance(metadata, Mapping):
        found = cast("Mapping[str, object]", metadata).get("viewport_trajectory")
        if isinstance(found, Mapping):
            return dict(cast("Mapping[str, Any]", found))
    return {"events": [], "output": output}


@dataclass
class ViewportExpect(Evaluator[Any, Any, Any]):
    """Run a Viewport ``expect`` block against the case's run; one named result per Viewport assertion."""

    expect: dict[str, Any]
    """The YAML ``expect:`` shape, validated when the evaluator is built."""
    assertions: dict[str, AssertionPlugin] = field(default_factory=dict[str, AssertionPlugin])
    """``use:`` plugins, on top of the ones registered with ``@assertion``."""
    pricing: dict[str, Any] | None = None
    """Prices merged over the bundled table, for cost budgets."""

    def __post_init__(self) -> None:
        issues = expect_issues(self.expect)
        if issues:
            raise SpecError(issues, code="evals.case_invalid", subject="expect")

    async def evaluate(self, ctx: EvaluatorContext[Any, Any, Any]) -> dict[str, EvaluationReason]:
        t = trajectory_of(ctx.output, ctx.metadata)
        plugins = {**registered_assertions(), **self.assertions}
        results = await aevaluate(self.expect, t, EvalContext(prices=merge_prices(self.pricing), plugins=plugins))
        return {r["name"]: EvaluationReason(value=bool(r["passed"]), reason=str(r["message"])) for r in results}
