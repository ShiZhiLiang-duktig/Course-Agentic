"""课程学习智能体各流程节点的实现。"""

import logging
from typing import Any

from app.core.config import settings
from app.graph.prompts import ANSWER_SYSTEM_PROMPT, build_answer_prompt
from app.graph.state import QAState
from app.services import agent_tools, llm_service, rag_service

logger = logging.getLogger(__name__)

try:  # 部分版本提供自定义流写出器
    from langgraph.config import get_stream_writer
except Exception:
    get_stream_writer = None


def _writer():
    """在流程运行时取得自定义流式事件写出器。"""
    if get_stream_writer is None:
        return None
    try:
        return get_stream_writer()
    except Exception:
        return None


def _trace_event(state: QAState, event: dict[str, Any]) -> list[dict[str, Any]]:
    """追加一条过程事件，并保留已有轨迹。"""
    return [*(state.get("agent_trace") or []), event]


def _emit(event: dict[str, Any]) -> None:
    """尽力发送流式事件；脱离流程直接测试节点时可能没有写出器。"""
    writer = _writer()
    if writer is not None:
        writer(event)


async def decompose_node(state: QAState) -> dict[str, Any]:
    """把复杂问题拆成若干可独立检索的子问题。

    只在第一跳执行：重试阶段已经有明确的 next_query，再拆一次只会增加模型调用，
    不会带来新的检索目标。
    """
    if int(state.get("retry_count") or 0) > 0:
        return {}

    result = await llm_service.decompose_question(
        state.get("question", ""),
        state.get("history") or [],
    )
    sub_questions = result.get("sub_questions") or []
    event = {
        "type": "decompose",
        "sub_questions": sub_questions,
        "source": result.get("source", "rule"),
        "count": len(sub_questions),
    }
    _emit(event)
    return {
        "sub_questions": sub_questions,
        "sub_question_source": result.get("source", "rule"),
        "agent_trace": _trace_event(state, event),
    }


async def plan_node(state: QAState) -> dict[str, Any]:
    """将问题和已有观察转换为受数量限制的工具计划。"""
    question = state.get("question", "").strip()
    retry_count = int(state.get("retry_count") or 0)
    plan = await llm_service.plan_agent(
        question,
        state.get("history") or [],
        state.get("observations") or [],
        retry_count=retry_count,
        next_query=state.get("next_query"),
        sub_questions=state.get("sub_questions") or [],
    )
    event = {
        "type": "plan",
        "intent": plan["intent"],
        "steps": plan["tool_calls"],
        "summary": plan["summary"],
        "source": plan["source"],
        "retry": retry_count,
        "hop": retry_count,
        "sub_questions": state.get("sub_questions") or [],
    }
    _emit(event)
    return {
        "intent": plan["intent"],
        "goal": plan["goal"],
        "plan": plan["tool_calls"],
        "plan_source": plan["source"],
        "plan_summary": plan["summary"],
        "agent_trace": _trace_event(state, event),
    }


async def execute_tools_node(state: QAState) -> dict[str, Any]:
    """执行计划中的工具，并将观察结果合并回智能体状态。"""
    course_id = int(state["course_id"])
    plan = list(state.get("plan") or [])[: settings.agent_max_tool_calls]
    observations = list(state.get("observations") or [])
    evidence = list(state.get("evidence") or [])
    trace = list(state.get("agent_trace") or [])

    for call in plan:
        name = call.get("name", "")
        arguments = call.get("arguments") or {}
        start_event = {
            "type": "tool_start",
            "tool": name,
            "arguments": arguments,
            "call_id": call.get("id", ""),
        }
        _emit(start_event)
        trace.append(start_event)
        try:
            # 会话标识来自服务端状态，模型无法指定要读哪个会话。
            result = await agent_tools.execute_tool(
                name,
                arguments,
                course_id,
                session_id=state.get("session_id"),
            )
        except Exception as exc:
            # 工具失败会转化为观察结果而不是流程崩溃，后续可重试或进入兜底。
            logger.exception("Agent 工具执行失败 tool=%s", name)
            result = {
                "tool": name,
                "arguments": arguments,
                "ok": False,
                "summary": f"工具执行失败：{exc}",
                "data": {},
                "error": str(exc),
                "latency_ms": 0,
            }
        observation = {
            "call_id": call.get("id", ""),
            **result,
        }
        observations.append(observation)
        if name == "search_course_materials" and result.get("ok"):
            # 多次检索可能命中同一片段，按引用标识合并并保留最高相似度。
            evidence = rag_service.merge_evidence(
                evidence,
                (result.get("data") or {}).get("items") or [],
            )

        result_event = {
            "type": "tool_result",
            "tool": name,
            "ok": bool(result.get("ok")),
            "summary": result.get("summary", ""),
            "latency_ms": result.get("latency_ms", 0),
            "call_id": call.get("id", ""),
        }
        _emit(result_event)
        trace.append(result_event)

    return {
        "plan": [],
        "observations": observations,
        "evidence": evidence,
        "retrieved": evidence,
        "agent_trace": trace,
    }


def _catalog_evidence(state: QAState) -> bool:
    """判断目录类问题是否取得了可用资料。

    目录和统计合并到同一个元数据工具后，判断口径也只剩一种：工具成功返回且资料数大于 0。
    """
    for observation in state.get("observations") or []:
        if not observation.get("ok"):
            continue
        if observation.get("tool") == "list_course_documents":
            data = observation.get("data") or {}
            return bool(data.get("ready_count") or data.get("count"))
    return False


async def reflect_node(state: QAState) -> dict[str, Any]:
    """检查证据是否充分，并决定生成、重试或兜底。"""
    intent = state.get("intent") or "qa"
    evidence = state.get("evidence") or []
    score = rag_service.best_score(evidence)
    retries = int(state.get("retry_count") or 0)
    # 跳数预算：max_hops 是显式的多跳配置，未设置时沿用历史的重试次数配置。
    max_hops = int(state.get("max_hops") or state.get("max_retries") or settings.agent_max_retries)

    if intent == "catalog":
        sufficient = _catalog_evidence(state)
        reason = "已取得课程资料信息" if sufficient else "当前课程没有可用资料"
    else:
        sufficient = bool(evidence) and score >= settings.score_threshold
        reason = (
            f"证据充分，最高相似度 {score:.3f}"
            if sufficient
            else f"证据不足，最高相似度 {score:.3f}，阈值 {settings.score_threshold:.3f}"
        )

    # 模型可以提出新查询，但不能突破系统设置的跳数预算。
    # 目录类问题不重试：再查一次元数据也不会凭空多出资料，直接兜底更快更省钱。
    should_retry = (
        not sufficient
        and intent != "catalog"
        and retries < max_hops
    )
    next_query = state.get("next_query") or ""
    new_retries = retries
    if should_retry:
        new_retries = retries + 1
        next_query = await llm_service.propose_retry_query(
            state.get("question", ""),
            state.get("observations") or [],
            new_retries,
            # 把上一跳命中的片段摘要带给模型，让下一跳围绕已有证据追问。
            evidence=evidence,
        )

    event = {
        "type": "reflection",
        "sufficient": sufficient,
        "should_retry": should_retry,
        "reason": reason,
        "retry": new_retries,
        "hop": new_retries,
        "evidence_count": len(evidence),
        "next_query": next_query if should_retry else "",
    }
    _emit(event)
    return {
        "is_relevant": sufficient,
        "evidence_sufficient": sufficient,
        "should_retry": should_retry,
        "reflection": reason,
        "retry_count": new_retries,
        "hop": new_retries,
        "max_hops": max_hops,
        "next_query": next_query,
        "rewritten_question": next_query
        if should_retry
        else (state.get("rewritten_question") or state.get("question", "")),
        "agent_trace": _trace_event(state, event),
    }


async def generate_node(state: QAState) -> dict[str, Any]:
    """仅使用已收集的证据生成流式回答。"""
    items = state.get("evidence") or state.get("retrieved") or []
    context = rag_service.build_context(items)
    observations = rag_service.summarize_observations(state.get("observations") or [])
    prompt = build_answer_prompt(
        state.get("question", ""),
        context,
        state.get("history") or [],
        observations=observations,
    )
    parts: list[str] = []
    async for token in llm_service.astream_answer(ANSWER_SYSTEM_PROMPT, prompt):
        parts.append(token)
        _emit({"type": "token", "content": token})
    answer = "".join(parts).strip()
    sources = rag_service.build_sources(items)
    _emit({"type": "sources", "sources": sources})
    return {"answer": answer, "sources": sources}


async def fallback_node(state: QAState) -> dict[str, Any]:
    """无法可靠生成时返回固定兜底说明。"""
    if state.get("intent") == "catalog":
        message = "当前课程还没有可用的课程资料，请教师先上传并完成索引。"
    else:
        message = "资料中没有找到足够证据来回答这个问题，建议换一种问法，或请教师补充相关课程资料。"
    _emit({"type": "token", "content": message})
    _emit({"type": "sources", "sources": []})
    return {"answer": message, "sources": []}
