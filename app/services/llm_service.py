"""对话模型访问、工具调用、重试查询生成和流式回答。"""

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI

from app.core.config import settings
from app.graph.prompts import (
    DECOMPOSE_SYSTEM_PROMPT,
    PLANNER_SYSTEM_PROMPT,
    RETRY_SYSTEM_PROMPT,
    build_decompose_prompt,
    build_planner_prompt,
    build_retry_prompt,
)
from app.services import agent_tools, rag_service

logger = logging.getLogger(__name__)

_llm: ChatOpenAI | None = None

# 出现这些信号时，问题更像是「多个子问题」或「对比类问题」，值得拆解后分别检索。
_DECOMPOSE_HINTS = (
    "和", "与", "以及", "还有", "同时", "并且",
    "区别", "对比", "比较", "分别", "各自", "异同",
    "?", "？", "；", ";",
)


def get_llm() -> ChatOpenAI:
    """每个进程创建一个兼容通用协议的对话模型客户端。"""
    global _llm
    if not settings.llm_api_key or "你的真实Key" in settings.llm_api_key:
        raise RuntimeError("LLM_API_KEY 未配置，请在 .env 中填写 DeepSeek API Key")
    if _llm is None:
        _llm = ChatOpenAI(
            model=settings.llm_model,
            api_key=settings.llm_api_key,
            base_url=settings.llm_base_url,
            temperature=0.2,
            timeout=settings.llm_timeout,
            max_retries=1,
            streaming=True,
        )
    return _llm


def _content_to_text(content) -> str:
    """将不同服务商的消息内容统一转换为纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                parts.append(str(item.get("text", "")))
            else:
                parts.append(str(item))
        return "".join(parts)
    return str(content or "")


async def rewrite_question(question: str, history: list[dict]) -> str:
    """将追问改写为可独立检索的问题。

    当前流程直接携带历史进行规划，此函数保留给兼容调用方和后续独立改写节点。
    """
    if not history:
        return question
    transcript = "\n".join(
        f"{'用户' if m.get('role') == 'user' else '助手'}：{m.get('content', '')}"
        for m in history[-6:]
    )
    system = (
        "你是一个问题改写助手。请结合对话历史，把用户的最新问题改写成一个"
        "语义完整、可以独立检索的问题。只输出改写后的问句，不要解释。"
    )
    human = f"对话历史：\n{transcript}\n\n最新问题：{question}\n\n改写后的问题："
    try:
        resp = await get_llm().ainvoke([SystemMessage(content=system), HumanMessage(content=human)])
        text = _content_to_text(resp.content).strip().strip("“”\"'")
        return text[:300] if text else question
    except Exception as exc:
        logger.warning("问题改写失败，使用原问题：%s", exc)
        return question


def infer_intent(tool_names: list[str]) -> str:
    """根据所选工具推导智能体状态中的粗略意图。

    只保留两种口径：选了元数据工具就是目录类（catalog），其余都是知识问答类（qa）。
    这个标签直接决定反思节点用哪套「证据是否充分」的判断标准，因此不需要独立的意图分类器。
    """
    if "list_course_documents" in tool_names:
        return "catalog"
    return "qa"


def needs_decomposition(question: str) -> bool:
    """判断问题是否值得先拆解。

    这是一次纯规则的前置过滤：短问题、单点概念问题直接跳过拆解，
    省掉一次模型调用，避免为了「看起来像 Agent」而无谓增加延迟和成本。
    """
    text = (question or "").strip()
    if len(text) < 8:
        return False
    return any(token in text for token in _DECOMPOSE_HINTS)


def _parse_sub_questions(raw: str, limit: int) -> list[str]:
    """解析模型返回的子问题数组，容忍 Markdown 代码块等常见包裹。"""
    text = (raw or "").strip()
    start = text.find("[")
    end = text.rfind("]")
    if start < 0 or end <= start:
        return []
    try:
        parsed = json.loads(text[start : end + 1])
    except Exception:
        return []
    if not isinstance(parsed, list):
        return []

    questions: list[str] = []
    for item in parsed:
        value = str(item).strip()
        # 过滤空串、重复项和过长条目，保证写入 State 的子问题可以直接拿去检索。
        if value and value not in questions and len(value) <= 200:
            questions.append(value)
    return questions[:limit]


async def decompose_question(
    question: str,
    history: list[dict],
    max_items: int | None = None,
) -> dict:
    """把复杂问题拆成若干可独立检索的子问题。

    返回值始终包含 source 字段：rule 表示规则判定无需拆解，llm 表示模型拆解，
    fallback 表示模型不可用或输出不合法时退回原问题。
    """
    limit = max(1, int(max_items or settings.agent_max_sub_questions))
    text = (question or "").strip()
    if not text:
        return {"sub_questions": [], "source": "rule"}
    # 规划器关闭时代表当前不依赖模型，拆解也走规则，保持行为一致。
    if not settings.agent_planner_enabled or not needs_decomposition(text):
        return {"sub_questions": [text], "source": "rule"}

    try:
        response = await asyncio.wait_for(
            get_llm().bind(streaming=False).ainvoke([
                SystemMessage(content=DECOMPOSE_SYSTEM_PROMPT),
                HumanMessage(content=build_decompose_prompt(text, history, limit)),
            ]),
            timeout=settings.agent_planner_timeout,
        )
        sub_questions = _parse_sub_questions(_content_to_text(response.content), limit)
        if not sub_questions:
            raise ValueError("拆解结果为空")
        return {"sub_questions": sub_questions, "source": "llm"}
    except Exception as exc:
        logger.warning("问题拆解失败，使用原问题：%s", exc)
        return {"sub_questions": [text], "source": "fallback"}


def _expand_sub_question_calls(
    calls: list[dict],
    sub_questions: list[str] | None,
) -> list[dict]:
    """把拆解结果落实成确定的检索调用。

    提示词只能「建议」模型按子问题分别检索，无法保证模型照做；这里在代码层兜底：
    只要拆出了多个子问题，就为每个子问题生成一次检索调用，受工具数量上限约束。
    """
    if not sub_questions or len(sub_questions) < 2:
        return calls

    others = [call for call in calls if call.get("name") != "search_course_materials"]
    queries: list[str] = []
    for text in sub_questions:
        value = str(text).strip()
        if value and value not in queries:
            queries.append(value)

    budget = max(1, settings.agent_max_tool_calls - len(others))
    expanded = list(others)
    for index, query in enumerate(queries[:budget]):
        expanded.append(
            {
                "id": f"subq_{index}",
                "name": "search_course_materials",
                "arguments": {"query": query},
            }
        )
    return expanded[: settings.agent_max_tool_calls]


def _normalize_tool_calls(raw_calls: list, question: str) -> list[dict]:
    """兼容不同服务商的工具调用格式，并只保留已注册工具。"""
    calls: list[dict] = []
    for index, raw in enumerate(raw_calls[: settings.agent_max_tool_calls]):
        if isinstance(raw, dict):
            name = str(raw.get("name", ""))
            arguments = raw.get("arguments") or raw.get("args") or {}
            call_id = str(raw.get("id") or f"call_{index}")
        else:
            name = str(getattr(raw, "name", ""))
            arguments = getattr(raw, "args", None) or getattr(raw, "arguments", None) or {}
            call_id = str(getattr(raw, "id", None) or f"call_{index}")
        if name not in agent_tools.TOOL_ARG_MODELS:
            # 在执行前过滤未知工具名。
            continue
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except Exception:
                arguments = {}
        if not isinstance(arguments, dict):
            arguments = {}
        if name == "search_course_materials" and not arguments.get("query"):
            arguments["query"] = question
        calls.append({"id": call_id, "name": name, "arguments": arguments})
    return calls


async def plan_agent(
    question: str,
    history: list[dict],
    observations: list[dict],
    retry_count: int = 0,
    next_query: str | None = None,
    sub_questions: list[str] | None = None,
) -> dict:
    """使用工具调用生成受数量限制的计划，并提供安全降级。

    sub_questions 来自拆解节点：有多个子问题时，计划会变成多条并行检索。
    """
    fallback_calls = agent_tools.fallback_plan(question, retry_count, next_query)
    if not settings.agent_planner_enabled:
        # 规则模式便于本地调试，也可在模型故障时降级。
        return {
            "intent": infer_intent([call["name"] for call in fallback_calls]),
            "goal": question,
            "tool_calls": fallback_calls,
            "summary": "使用规则规划",
            "source": "fallback",
        }

    try:
        # 模型只返回工具名和参数，真正执行发生在工具执行节点。
        planner = get_llm().bind(streaming=False).bind_tools(
            agent_tools.TOOL_SPECS,
            tool_choice="auto",
        )
        human = build_planner_prompt(
            question,
            history,
            observations,
            retry_count,
            next_query,
            sub_questions=sub_questions,
        )
        response = await asyncio.wait_for(
            planner.ainvoke([
                SystemMessage(content=PLANNER_SYSTEM_PROMPT),
                HumanMessage(content=human),
            ]),
            timeout=settings.agent_planner_timeout,
        )
        calls = _normalize_tool_calls(getattr(response, "tool_calls", []) or [], question)
        if not calls:
            raise ValueError("规划器没有返回工具调用")

        if retry_count:
            # 已经检索过至少一跳，此时不允许回到目录查询，
            # 直接围绕新查询补证据，保证多跳检索一定能推进。
            if not calls or next_query:
                calls = [
                    {
                        "id": f"retry_{retry_count}",
                        "name": "search_course_materials",
                        "arguments": {"query": next_query or question},
                    }
                ]

        # 代码层兜底：拆出几个子问题，就真的检索几次。
        calls = _expand_sub_question_calls(calls, sub_questions)
        intent = infer_intent([call["name"] for call in calls])
        return {
            "intent": intent,
            "goal": question,
            "tool_calls": calls,
            "summary": "、".join(call["name"] for call in calls),
            "source": "llm",
        }
    except Exception as exc:
        # 规划失败应降级为规则计划，而不是直接使请求失败。
        logger.warning("Agent 规划失败，使用规则兜底：%s", exc)
        return {
            "intent": infer_intent([call["name"] for call in fallback_calls]),
            "goal": question,
            "tool_calls": fallback_calls,
            "summary": "规则兜底规划",
            "source": "fallback",
        }


async def propose_retry_query(
    question: str,
    observations: list[dict],
    attempt: int,
    evidence: list[dict] | None = None,
) -> str:
    """证据不足时生成不同的检索问题。

    传入 evidence 时会把已命中的片段摘要带给模型，让下一跳围绕已有证据追问，
    而不是把同一批同义词再查一遍。
    """
    fallback = rag_service.expand_query(question, attempt)
    digest = rag_service.evidence_digest(evidence or [])
    try:
        response = await asyncio.wait_for(
            get_llm().ainvoke([
                SystemMessage(content=RETRY_SYSTEM_PROMPT),
                HumanMessage(content=build_retry_prompt(question, attempt, observations, digest)),
            ]),
            timeout=settings.agent_planner_timeout,
        )
        text = _content_to_text(response.content).strip()
        # 模型未遵守“只输出查询”要求时，去掉常见包裹符号。
        text = re.sub(r"^[\"'`“”‘’]+|[\"'`“”‘’]+$", "", text).strip()
        if not text or text == question:
            return fallback
        return text[:300]
    except Exception as exc:
        logger.warning("生成重试查询失败，使用规则扩展：%s", exc)
        return fallback


async def astream_answer(system_prompt: str, human_prompt: str) -> AsyncIterator[str]:
    """从配置的对话模型流式读取回答片段。"""
    llm = get_llm()
    messages = [SystemMessage(content=system_prompt), HumanMessage(content=human_prompt)]
    async for chunk in llm.astream(messages):
        text = _content_to_text(chunk.content)
        if text:
            yield text
