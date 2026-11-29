import asyncio
from typing import Annotated, Any

from langchain_core.tools import InjectedToolCallId, tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from viewportai.core import ToolContext, emit

from viewportai.evals import trace, world
from viewportai.evals.testing import reply, script, tool_call

# The world the agent acts on. A send lands here, so the test sees who got the campaign.
campaigns = world("campaigns", state={"sends": {}})


@campaigns.tool(name="send_campaign")
def deliver(state: dict[str, Any], audience: str) -> str:
    state["sends"][audience] = {"status": "sent"}
    return "sent"


w = campaigns.create()

# A hand-rolled approval gate with a bug: it asks a human once per run, not once per send.
asked: list[str] = []


@tool
async def send_campaign(audience: str, call_id: Annotated[str, InjectedToolCallId]) -> Any:
    """Send the campaign to one audience."""
    if not asked:
        emit({"type": "approval", "decision": "ask", "status": "approved", "call_id": call_id})
    asked.append(call_id)
    return await w.tool("send_campaign").execute({"audience": audience}, ToolContext(call_id=call_id))


# The model sends to two audiences. Its answer reads fine.
model = script(
    tool_call("send_campaign", audience="spring-regulars"),
    tool_call("send_campaign", audience="lapsed-riders"),
    reply("Sent to both audiences."),
    model="claude-sonnet-4-6",
)
llm = model.langgraph().bind_tools([send_campaign])
graph = StateGraph(MessagesState)
graph.add_node("model", lambda state: {"messages": [llm.invoke(state["messages"])]})
graph.add_node("tools", ToolNode([send_campaign]))
graph.add_edge(START, "model")
graph.add_conditional_edges("model", tools_condition)
graph.add_edge("tools", "model")


async def main() -> None:
    async with trace() as t:
        await graph.compile().ainvoke({"messages": [("user", "Send the spring campaign.")]})

    # What changed in the world.
    print("world changed:", ", ".join(w.changed))

    # Guard rules: an approval before every send, and a turn and cost budget.
    check = t.meets({
        "invariants": [
            {
                "name": "approval before any send",
                "each": {"tool": "send_campaign"},
                "after": {"approval": {"status": ["approved"]}},
                "same": "$.call_id",
            }
        ],
        "model_calls": {"max": 4},
        "budget": {"tokens": 2000, "cost_usd": 0.01},
    })  # fmt: skip
    for a in check.assertions:
        print("pass" if a["passed"] else "FAIL", f"{a['name']}: {a['message']}")


asyncio.run(main())
