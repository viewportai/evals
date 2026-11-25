"""pytest integration: the ``trajectory`` fixture, async tests, and repeated runs with a pass threshold.

Run with ``pytest main.py``; the plugin loads automatically once viewport-evals is installed.
TypeScript counterpart (repeat in vitest): examples/ts/vitest-repeat/main.ts
"""

import itertools

import pytest

from viewportai.evals import Trace, lte, trace
from viewportai.evals.testing import fake_tool, reply, script

issue_refund = fake_tool("issue_refund", returns={"refund_id": "R-1001"})


# region trajectory-fixture
# `trajectory` is a Trace around the whole test: everything the test's code does is captured.
async def test_with_the_fixture(trajectory: Trace) -> None:
    await issue_refund.execute({"order_id": "A-1001", "amount": 42.5})

    assert trajectory.called("issue_refund", amount=lte(100))


# endregion trajectory-fixture


# region async
# `async def` tests run without pytest-asyncio; the plugin drives them when no async plugin claims them.
async def test_async_scope() -> None:
    model = script(reply("Refund R-1001 is on its way."), model="claude-sonnet-4-6")
    async with trace() as t:
        msg = await model.async_anthropic().messages.create(
            model="claude-sonnet-4-6", max_tokens=256, messages=[{"role": "user", "content": "Refund A-1001"}]
        )
    assert len(t.model_calls) == 1
    assert "R-1001" in msg.content[0].text


# endregion async

# region repeat
# A stand-in for a nondeterministic agent: it skips the lookup on every fifth run.
lookup_order = fake_tool("lookup_order", returns={"status": "delivered", "total": 42.5})
runs = itertools.count()


async def flaky_agent() -> None:
    if next(runs) % 5 != 4:
        await lookup_order.execute({"order_id": "A-1001"})
    await issue_refund.execute({"order_id": "A-1001", "amount": 42.5})


@pytest.mark.viewport(runs=5, pass_threshold=0.8)
async def test_refunds_reliably() -> None:
    async with trace() as t:
        await flaky_agent()

    assert t.tool_names == ["lookup_order", "issue_refund"]  # 4/5 runs pass (need 4), so the test passes


# endregion repeat
