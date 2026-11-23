"""智能体各流程节点之间传递的状态。

流程编排框架会将节点返回的更新合并到共享状态，因此这里的字段结构连接了
规划、工具观察、证据、反思判断和最终输出。
"""

from typing import Any, TypedDict


class ToolCall(TypedDict, total=False):
    """规划器提出的一次结构化工具调用。"""
    id: str
    name: str
    arguments: dict[str, Any]


class ToolObservation(TypedDict, total=False):
    """工具执行后形成的统一观察结果。"""
    call_id: str
    tool: str
    arguments: dict[str, Any]
    ok: bool
    summary: str
    data: dict[str, Any]
    error: str | None
    latency_ms: int


class QAState(TypedDict, total=False):
    """课程智能体所有节点共用的数据约定。"""

    # 单次智能体运行期间不变的请求上下文。
    session_id: str
    user_id: int
    course_id: int
    question: str
    history: list[dict[str, Any]]

    # 问题拆解结果：复杂问题会被拆成多个可独立检索的子问题。
    sub_questions: list[str]
    sub_question_source: str

    # 规划器输出和受限的执行历史。
    intent: str
    goal: str
    plan: list[ToolCall]
    plan_source: str
    plan_summary: str
    observations: list[ToolObservation]
    # retry_count 与 hop 同值：一次重试就是一次「基于上一跳证据的再检索」。
    retry_count: int
    max_retries: int
    hop: int
    max_hops: int
    next_query: str

    # 检索证据以及决定后续路由的反思结论。
    rewritten_question: str
    evidence: list[dict[str, Any]]
    retrieved: list[dict[str, Any]]
    is_relevant: bool
    evidence_sufficient: bool
    should_retry: bool
    reflection: str

    # 最终回答及用于流式展示和排查的过程轨迹。
    answer: str
    sources: list[dict[str, Any]]
    agent_trace: list[dict[str, Any]]
    error: str | None
