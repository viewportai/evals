"""Assertion plugins: your own checks, used from YAML as ``use: [name]`` or ``use: [{name: options}]``.

TypeScript counterpart: examples/ts/plugins/main.ts
"""

import re

from pydantic import BaseModel, PositiveInt

from viewportai.evals import (
    MemoryFixtureStore,
    Outcome,
    Trajectory,
    assertion,
    parse_case_file,
    resolve_config,
    run_cases,
)
from viewportai.evals.testing import reply, script


# region define
# A pydantic model on the second parameter validates the options. Return a bool or an Outcome.
class MaxWords(BaseModel):
    max: PositiveInt


@assertion("max-words")
def max_words(t: Trajectory, options: MaxWords) -> Outcome:
    n = len(str(t.output or "").split())
    return Outcome(n <= options.max, f"{n} words (max {options.max})")


@assertion("no-phone-numbers")
def no_phone_numbers(t: Trajectory, _options: None) -> bool:
    return not re.search(r"\b\d{3}[-. ]\d{3}[-. ]\d{4}\b", str(t.output or ""))


# endregion define


# region register
# Decorated plugins register on import (put them in conftest.py or a module your config imports).
def support_agent(prompt: str) -> str:
    client = script(reply("Refund R-1001 is on its way. Call us at 555-010-0199 with questions.")).anthropic()
    msg = client.messages.create(
        model="claude-sonnet-4-6", max_tokens=256, messages=[{"role": "user", "content": prompt}]
    )
    return msg.content[0].text


config = resolve_config(agent=support_agent)
# endregion register

# region use
cases = parse_case_file(
    """
id: short-reply
input: "My order A-1001 arrived damaged."
expect:
  use:
    - max-words: { max: 20 }
    - no-phone-numbers
""",
    "evals/short-reply.yaml",
)
report = run_cases(cases, config=config, store=MemoryFixtureStore(), mode="auto")
for a in report["verdicts"][0]["runs"][0]["assertions"]:
    print(f"{'pass' if a['passed'] else 'FAIL'} {a['name']}: {a['message']}")
# pass use:max-words: 12 words (max 20)
# FAIL use:no-phone-numbers: failed
assert report["verdicts"][0]["status"] == "fail"
# endregion use
