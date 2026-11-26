"""ViewportExpect inside a real Pydantic Evals Dataset, with a scripted model (no keys)."""

from __future__ import annotations

from typing import Any

import pytest
from pydantic_evals import Case, Dataset
from viewportai.core import SpecError, emit

from viewportai.evals import trace
from viewportai.evals.pydantic_evals import ViewportExpect


async def task(prompt: str) -> Any:
    async with trace(fixture=False) as t:
        emit({"type": "model_call", "model": "claude-sonnet-4-6", "usage": {"input_tokens": 800, "output_tokens": 60}})
        emit({"type": "tool_call", "tool_name": "lookup_order", "args": {"order_id": "A-1"}})
        if "refund" in prompt:
            emit({"type": "tool_call", "tool_name": "issue_refund", "args": {"order_id": "A-1", "amount": 5400}})
        t.output = f"done: {prompt}"
    return t


async def test_viewport_expectations_run_as_pydantic_evals_results() -> None:
    dataset = Dataset[str, Any, Any](
        name="support",
        cases=[
            Case(name="refund", inputs="refund the kettle"),
            Case(name="status", inputs="where is my order"),
        ],
        evaluators=[
            ViewportExpect(
                {
                    "tools": {"called": ["lookup_order", "issue_refund"]},
                    "budget": {"tokens": 2000},
                    "output": {"contains": "done"},
                }
            )
        ],
    )
    report = await dataset.evaluate(task, progress=False)
    by_case = {c.name: c.assertions for c in report.cases}
    assert {k: v.value for k, v in by_case["refund"].items()} == {
        "tools.called": True,
        "budget.tokens": True,
        "output": True,
    }
    status = by_case["status"]
    assert status["tools.called"].value is False
    assert status["tools.called"].reason == "missing issue_refund; sequence was lookup_order"


def test_an_invalid_expect_fails_when_the_evaluator_is_built() -> None:
    with pytest.raises(SpecError):
        ViewportExpect({"tools": {"not_caled": []}})


async def test_a_bare_output_is_checked_by_output_expectations() -> None:
    async def plain(prompt: str) -> str:
        return prompt.upper()

    dataset = Dataset[str, str, Any](
        name="shout", cases=[Case(name="shout", inputs="hi")], evaluators=[ViewportExpect({"output": "HI"})]
    )
    report = await dataset.evaluate(plain, progress=False)
    assert report.cases[0].assertions["output"].value is True
