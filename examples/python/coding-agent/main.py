"""Coding agent: a Claude Agent SDK agent fixes a bug in a small repo and runs its tests.

The real Claude Code child process does the work (Read, Edit and Bash run for real in a temp workspace); only the
model is scripted, served on 127.0.0.1. Run: ``pytest main.py``. TypeScript counterpart: examples/ts/coding-agent
"""

from __future__ import annotations

import json
import os
from typing import TYPE_CHECKING

from claude_agent_sdk import ClaudeAgentOptions, ResultMessage

from viewportai.evals import contains, ends_with, starts_with, trace
from viewportai.evals.claude_agent_sdk import query
from viewportai.evals.testing import reply, script, tool_call

if TYPE_CHECKING:
    from pathlib import Path


# region agent
# `query` from the adapter has the SDK's signature. It merges capture hooks into your options (yours still run) and
# reads model calls, cost and the final result from the message stream.
async def coding_agent(prompt: str, options: ClaudeAgentOptions) -> str | None:
    result = None
    async for message in query(prompt=prompt, options=options):  # read to the end, so the child process exits cleanly
        if isinstance(message, ResultMessage) and message.subtype == "success":
            result = message.result
    return result


# endregion agent


# region workspace
def make_repo(root: Path) -> Path:
    """A tiny repo with a failing test: "Ride Report: Day 2!" slugifies to "ride-report--day-2"."""
    (root / "slug.py").write_text(
        'import re\n\n\ndef slugify(s):\n    return re.sub(r"[^a-z0-9]", "-", s.lower()).strip("-")\n'
    )
    (root / "test_slug.py").write_text(
        "import unittest\n\nfrom slug import slugify\n\n\n"
        "class SlugTest(unittest.TestCase):\n"
        "    def test_collapses_punctuation_runs(self):\n"
        '        self.assertEqual(slugify("Ride Report: Day 2!"), "ride-report-day-2")\n'
    )
    return root / "slug.py"


# endregion workspace


# region test
async def test_fixes_the_slug_bug_and_runs_the_tests(tmp_path: Path) -> None:
    slug = make_repo(tmp_path)
    model = script(
        tool_call("Read", file_path=str(slug)),
        tool_call("Edit", file_path=str(slug), old_string='r"[^a-z0-9]"', new_string='r"[^a-z0-9]+"'),
        tool_call("Bash", command="python3 -m unittest", description="Run the tests"),
        reply("Fixed: slugify now collapses runs of punctuation into one dash. The test passes."),
        model="claude-sonnet-4-6",
    )

    with model.claude_agent_sdk() as server:  # serves the script; `env` points Claude Code at it
        options = ClaudeAgentOptions(
            cwd=tmp_path, permission_mode="bypassPermissions", setting_sources=[], env={**os.environ, **server.env}
        )
        # The model is a script, so there is nothing to record or replay.
        async with trace(fixture=False) as t:
            t.output = await coding_agent("The slug test fails. Fix slugify and run the tests.", options)

    assert t.tool_names == ["Read", "Edit", "Bash"]
    assert t.called("Edit", file_path=ends_with("slug.py"), new_string=contains("]+"))
    assert t.called("Bash", command=starts_with("python3 -m unittest"))
    assert not t.called("Write")
    assert len(t.model_calls) == 4
    assert t.meets({"budget": {"tokens": 4000, "cost_usd": 0.05}})

    # The edit really happened, and the real test run saw it.
    assert 'r"[^a-z0-9]+"' in slug.read_text()
    assert "OK" in json.dumps(t.calls("Bash")[0].result)
    model.assert_consumed()


# endregion test
