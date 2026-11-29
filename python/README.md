# viewport-evals

Tests for agents that act. Test the world, not the path: assert what your agent changed in a simulated world and the
rules it must never break (a tool it must never call, an approval before a side effect, a turn and cost budget),
offline in pytest or from the `viewport-evals` CLI. Pin the tool sequence only where order truly matters. Import it as
`viewportai.evals`.

```python
from typing import Annotated, Any

from langchain_core.tools import InjectedToolCallId, tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from viewportai.core import ToolContext

from viewportai.evals import trace, world
from viewportai.evals.testing import reply, script, tool_call

# A simulated shop: plain JSON state plus a tool that changes it.
shop = world("shop", state={"refunds": {}})


@shop.tool(name="issue_refund")
def record_refund(state: dict[str, Any], order_id: str, amount: float) -> str:
    state["refunds"][order_id] = {"amount": amount}
    return "refunded"


async def test_refunds_a_damaged_order() -> None:
    w = shop.create()

    @tool
    def lookup_order(order_id: str) -> str:
        """Look up an order by id."""
        return f"{order_id}: delivered, damaged, total 42.50"

    @tool
    async def issue_refund(order_id: str, amount: float, call_id: Annotated[str, InjectedToolCallId]) -> Any:
        """Refund an order."""
        args = {"order_id": order_id, "amount": amount}
        return await w.tool("issue_refund").execute(args, ToolContext(call_id=call_id))

    # A scripted model, so the test needs no keys. With a real model, the first run records and CI replays.
    model = script(
        tool_call("lookup_order", order_id="A-1001"),
        tool_call("issue_refund", order_id="A-1001", amount=42.5),
        reply("Refund R-1001 is on its way."),
    )
    tools = [lookup_order, issue_refund]
    llm = model.langgraph().bind_tools(tools)
    graph = StateGraph(MessagesState)
    graph.add_node("model", lambda state: {"messages": [llm.invoke(state["messages"])]})
    graph.add_node("tools", ToolNode(tools))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    agent = graph.compile()

    async with trace() as t:
        await agent.ainvoke({"messages": [("user", "My order A-1001 arrived damaged.")]})

    # What changed in the world.
    assert w.changed == ["$.refunds['A-1001']"]
    assert w.state["refunds"]["A-1001"] == {"amount": 42.5}

    # Guard rules: a tool it must never call, and a turn and token budget.
    assert not t.called("delete_account")
    assert len(t.model_calls) <= 4
    assert t.meets({"budget": {"tokens": 2000}})

    # Order matters here: the refund amount comes from the lookup.
    assert t.tool_names == ["lookup_order", "issue_refund"]
```

The pytest plugin loads on install, and `async def` tests run without pytest-asyncio.

```sh
pip install "viewport-evals[langgraph]" pytest    # or: uv add --dev "viewport-evals[langgraph]" pytest
```

The example above is a LangGraph agent, so it needs the `langgraph` extra; save it as `test_refunds.py` and run
`pytest`. Other adapters are separate extras. The package also installs
a `viewport-evals` command (run YAML cases, show recorded runs, serve the results viewer): `viewport-evals --help`.

Needs Python 3.11 or later. To build from source, see the [repository README](https://github.com/viewportai/evals#from-source).

- Repository, examples and status: [github.com/viewportai/evals](https://github.com/viewportai/evals)
- Docs: [docs.getviewport.com/evals](https://docs.getviewport.com/evals)
- TypeScript package: `@viewportai/evals` on npm, with identical verdicts for the same case files.

Apache-2.0.
