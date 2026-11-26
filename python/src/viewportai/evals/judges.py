"""Judges grade values for ``judge`` matchers (``output: {judge: {rubric: ...}}``). A judge is core's
``async (JudgeRequest) -> JudgeVerdict``. Viewport Evals never calls a model on its own: ``llm_judge`` builds a judge
from any completion function you give it, and verdicts are cached in fixtures so replay never pays."""

from __future__ import annotations

import inspect
import json
import math
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import replace

from viewportai.core import Judge, JudgeRequest, JudgeVerdict, format_value, stable_json, to_json_value

from ._errors import ViewportEvalsError

__all__ = [
    "FakeJudge",
    "Judge",
    "JudgeRequest",
    "JudgeVerdict",
    "fake_judge",
    "judge_prompt",
    "llm_judge",
    "parse_judge_answer",
]


def judge_prompt(req: JudgeRequest) -> str:
    """The default grading prompt: rubric, value, and a strict JSON answer format."""
    value = req.value if isinstance(req.value, str) else stable_json(to_json_value(req.value), indent=2)
    return "\n".join(
        [
            "You are grading the output of an AI agent against a rubric. Be strict and literal.",
            "",
            "<rubric>",
            req.rubric,
            "</rubric>",
            "",
            "<value>",
            value,
            "</value>",
            "",
            "Answer with one JSON object and nothing else: "
            '{"passed": true|false, "score": <number from 0 to 1>, "reason": "<one sentence>"}',
        ]
    )


_FENCE = re.compile(r"```(?:json)?\s*([\s\S]*?)```")


def parse_judge_answer(text: str, threshold: float | None = None) -> JudgeVerdict:
    """The first JSON object in the answer (fenced or bare). Without ``passed``, ``score >= threshold`` decides."""
    m = _FENCE.search(text)
    for c in [s for s in (m.group(1) if m else None, text) if s is not None]:
        start, end = c.find("{"), c.rfind("}")
        if start < 0 or end <= start:
            continue
        try:
            parsed = json.loads(c[start : end + 1])
        except ValueError:
            continue
        if not isinstance(parsed, Mapping):
            continue
        raw = parsed.get("score")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        score = (
            min(1.0, max(0.0, float(raw)))
            if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw)
            else None
        )
        p = parsed.get("passed")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        passed = (
            p
            if isinstance(p, bool)
            else (score >= (0.5 if threshold is None else threshold))
            if score is not None
            else None
        )
        if passed is None:
            continue
        reason = parsed.get("reason")  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        return JudgeVerdict(passed=passed, score=score, reason=reason if isinstance(reason, str) else None)
    raise ViewportEvalsError(
        "evals.judge_invalid",
        f'the judge did not answer with {{"passed", "score", "reason"}} JSON: {format_value(text)}',
    )


def llm_judge(
    *,
    complete: Callable[[str, JudgeRequest], str | Awaitable[str]],
    prompt: Callable[[JudgeRequest], str] = judge_prompt,
) -> Judge:
    """A judge backed by your own model call: ``llm_judge(complete=lambda prompt, req: my_model(prompt))``."""

    async def judge(req: JudgeRequest) -> JudgeVerdict:
        answer = complete(prompt(req), req)
        text = await answer if inspect.isawaitable(answer) else answer
        return parse_judge_answer(text, req.threshold)

    return judge


class FakeJudge:
    """A deterministic judge for tests: verdicts consumed in order, or a function. ``requests`` records every call."""

    def __init__(
        self,
        script: Sequence[JudgeVerdict] | Callable[[JudgeRequest], JudgeVerdict | Awaitable[JudgeVerdict]],
    ) -> None:
        self._script = script
        self._next = 0
        self.requests: list[JudgeRequest] = []

    async def __call__(self, req: JudgeRequest) -> JudgeVerdict:
        self.requests.append(req)
        if callable(self._script):
            v = self._script(req)
            return await v if inspect.isawaitable(v) else v
        if self._next >= len(self._script):
            raise ViewportEvalsError(
                "evals.script_exhausted",
                f"fake_judge has no verdict left for rubric {format_value(req.rubric)} ({len(self._script)} scripted)",
            )
        v = self._script[self._next]
        self._next += 1
        return replace(v)


def fake_judge(
    script: Sequence[JudgeVerdict | Mapping[str, object]]
    | Callable[[JudgeRequest], JudgeVerdict | Awaitable[JudgeVerdict]]
    | None = None,
) -> FakeJudge:
    """``fake_judge([JudgeVerdict(passed=True, score=0.9)])``. Mappings ``{"passed": ..., "score": ...}`` work too."""
    if script is None:
        return FakeJudge([JudgeVerdict(passed=True, score=1)])
    if callable(script):
        return FakeJudge(script)
    return FakeJudge([v if isinstance(v, JudgeVerdict) else JudgeVerdict(**v) for v in script])  # type: ignore[arg-type]
