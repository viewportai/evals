"""Judges: grade output with a model you choose. Evals never calls a model on its own: a judge is your function.

Verdicts are cached in the fixture, so replay and CI never pay for a judge call.

TypeScript counterpart: examples/ts/judges/main.ts
"""

import asyncio

from viewportai.evals import (
    MemoryFixtureStore,
    judge,
    llm_judge,
    parse_case_file,
    resolve_config,
    run_cases,
    trace,
)
from viewportai.evals.testing import fake_judge, reply, script


# region llm-judge
# Build a judge from any completion function. It gets the grading prompt and returns the model's text, which must
# be JSON: {"passed": true, "score": 0.9, "reason": "..."}.
def complete(prompt: str, _request: object) -> str:
    # In your project: send `prompt` to your model and return its text.
    assert "Apologizes and gives a refund id" in prompt
    return '{"passed": true, "score": 0.9, "reason": "apologizes and names R-1001"}'


strict = llm_judge(complete=complete)
# endregion llm-judge


# region in-code
async def main() -> None:
    with trace(judge=strict, allow_empty=True) as t:
        t.output = "Sorry about that! Refund R-1001 is on its way."
    check = await t.ameets({"output": judge("Apologizes and gives a refund id", threshold=0.8)})
    assert check, check


# A judge that awaits IO needs ameets; t.meets raises evals.judge_needs_async when a judge suspends.
asyncio.run(main())
# endregion in-code

# region cached
# In YAML: `output: { judge: { rubric: ..., threshold: 0.8 } }`. A fake judge stands in for the model here.
grader = fake_judge([{"passed": True, "score": 0.9, "reason": "polite, has the refund id"}])
cases = parse_case_file(
    """
id: polite-refund
input: "My order A-1001 arrived damaged."
expect:
  output: { judge: { rubric: "Apologizes and gives a refund id", threshold: 0.8 } }
""",
    "evals/polite-refund.yaml",
)


def support_agent(prompt: str) -> str:
    """One model call that answers the customer. The model is a script, so this runs with no keys."""
    client = script(reply("Sorry about that! Refund R-1001 is on its way.")).anthropic()
    msg = client.messages.create(
        model="claude-sonnet-4-6", max_tokens=256, messages=[{"role": "user", "content": prompt}]
    )
    return msg.content[0].text


config = resolve_config(agent=support_agent, judges={"default": grader})
store = MemoryFixtureStore()

first = run_cases(cases, config=config, store=store, mode="auto", ci=False)  # a local run
assert first["verdicts"][0]["status"] == "pass"
assert len(grader.requests) == 1  # judged once, verdict written to the fixture's `judgments`

ci = run_cases(cases, config=config, store=store, mode="replay", ci=True)
assert ci["verdicts"][0]["status"] == "pass"
assert len(grader.requests) == 1  # replay used the cached verdict: no judge call
# endregion cached
