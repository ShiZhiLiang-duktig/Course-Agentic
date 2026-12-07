"""课程智能体的流程拓扑。

流程经过规划、工具执行和反思，然后进入生成、重试或兜底，循环次数受限。
"""

from collections.abc import AsyncIterator
from typing import Any

from langgraph.graph import END, START, StateGraph

from app.graph.nodes import (
    decompose_node,
    execute_tools_node,
    fallback_node,
    generate_node,
    plan_node,
    reflect_node,
)
from app.graph.state import QAState


def route_after_validate(state: QAState) -> str:
    """为旧测试和调用方保留的兼容路由。"""
    return "generate" if state.get("is_relevant") else "fallback"


def route_after_plan(state: QAState) -> str:
    """根据计划决定是执行工具还是直接兜底。"""
    # 计划为空说明规划器没有给出任何可用工具，直接走兜底，不空转。
    return "execute_tools" if state.get("plan") else "fallback"


def route_after_reflect(state: QAState) -> str:
    """选择反思之后允许的三个出口之一。"""
    if state.get("evidence_sufficient"):
        return "generate"
    if state.get("should_retry"):
        return "plan"
    return "fallback"


def build_graph():
    """编译智能体状态机。"""
    builder = StateGraph(QAState)
    # 先拆解再规划：复杂问题在进入工具体系前就被拆成可独立检索的子问题。
    builder.add_node("decompose", decompose_node)
    # 节点名不能与 QAState 中的 plan 字段冲突。
    builder.add_node("plan_tools", plan_node)
    builder.add_node("execute_tools", execute_tools_node)
    builder.add_node("reflect", reflect_node)
    builder.add_node("generate", generate_node)
    builder.add_node("fallback", fallback_node)

    builder.add_edge(START, "decompose")
    builder.add_edge("decompose", "plan_tools")
    # 计划至少需要一个工具调用，否则安全地进入兜底。
    builder.add_conditional_edges(
        "plan_tools",
        route_after_plan,
        {"execute_tools": "execute_tools", "fallback": "fallback"},
    )
    # 工具执行后必须经过反思，不能直接生成。
    builder.add_edge("execute_tools", "reflect")
    builder.add_conditional_edges(
        "reflect",
        route_after_reflect,
        {"generate": "generate", "plan": "plan_tools", "fallback": "fallback"},
    )
    builder.add_edge("generate", END)
    builder.add_edge("fallback", END)
    return builder.compile()


graph = build_graph()


async def astream_events(state: QAState) -> AsyncIterator[dict[str, Any]]:
    """逐个产出节点事件，最后产出一条最终状态事件。

    接口层会将这些字典转换为服务端推送事件。
    """
    final_state: dict[str, Any] | None = None
    async for mode, data in graph.astream(state, stream_mode=["custom", "values"]):
        if mode == "custom":
            yield data
        elif mode == "values":
            final_state = data
    yield {"type": "final", "state": final_state or {}}
