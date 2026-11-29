# viewport-evals

Tests for agents that act: assert which tools your agent called, with which arguments, in how many model round trips
and at what cost, offline in pytest or from the `viewport-evals` CLI. Import it as `viewportai.evals`.

```python
from agents import Agent, Runner, function_tool

from viewportai.evals import lte, trace
from viewportai.evals.testing import reply, script, tool_call


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order by id."""
    return f"{order_id}: delivered, damaged"


@function_tool
def issue_refund(order_id: str, amount: float) -> str:
    """Refund an order."""
    return "R-1001"


async def test_refunds_a_damaged_order() -> None:
    # A scripted model, so the test needs no keys. With a real model, the first run records and CI replays.
    model = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 is on its way."),
    )
    agent = Agent(name="support", model=model.openai_agents(), tools=[lookup_order, issue_refund])

    with trace() as t:
        await Runner.run(agent, "My order A-1001 arrived damaged.")

    assert t.tool_names == ["lookup_order", "issue_refund"]
    assert t.called("issue_refund", order_id="A-1001", amount=lte(100))
    assert len(t.model_calls) == 3
```

The pytest plugin loads on install, and `async def` tests run without pytest-asyncio.

Not yet on PyPI; the first release is planned for December 2026. Until then, install from source as the
[repository README](https://github.com/viewportai/evals#install) shows.

- Repository, examples and status: [github.com/viewportai/evals](https://github.com/viewportai/evals)
- Docs: [docs.getviewport.com/evals](https://docs.getviewport.com/evals)
- TypeScript package: `@viewportai/evals` on npm, with identical verdicts for the same case files.

Apache-2.0.
