"""课程智能体可以调用的受控工具。

模型只负责选择工具和提出参数，本模块负责校验并执行，使模型无法直接访问
数据库或向量存储。

当前只开放三个工具，与简历描述一一对应：
1. search_course_materials —— 课程语义检索；
2. list_course_documents   —— 文档元数据查询（列表 + 统计，同一份元数据的两种问法）；
3. get_session_memory      —— 会话记忆读取（按需回捞，补足 State 里只带的最近一轮）。
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

from pydantic import BaseModel, Field, ValidationError

from app.core.config import settings
from app.db.models import Course, Document
from app.db.session import SessionLocal
from app.services import rag_service, session_service


class SearchMaterialsArgs(BaseModel):
    """课程语义检索的校验参数。"""
    query: str = Field(min_length=1, max_length=1000, description="要在课程资料中检索的问题或关键词")
    top_k: int | None = Field(default=None, ge=1, le=10, description="返回的候选片段数量")


class ListDocumentsArgs(BaseModel):
    """查询课程资料元数据的参数。"""
    include_failed: bool = Field(default=False, description="是否包含索引失败的资料")


class SessionMemoryArgs(BaseModel):
    """读取当前会话记忆的参数。"""
    max_turns: int = Field(default=3, ge=1, le=10, description="读取最近几轮对话")


TOOL_SPECS: list[dict[str, Any]] = [
    # 这些结构化工具定义会交给规划器，工具描述本身也是路由规则的一部分。
    {
        "type": "function",
        "function": {
            "name": "search_course_materials",
            "description": (
                "按语义检索当前课程的知识片段。回答课程概念、原理、步骤、对比、"
                "章节内容等问题时优先使用。一次只检索一个明确子问题。"
            ),
            "parameters": SearchMaterialsArgs.model_json_schema(),
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_course_documents",
            "description": (
                "查询当前课程的资料元数据：有哪些资料、每份资料的索引状态和片段数量，"
                "以及资料总数、可用资料数、总片段数等统计信息。"
                "询问「有哪些资料」「多少份资料」「索引成功了吗」都用这个工具。"
            ),
            "parameters": ListDocumentsArgs.model_json_schema(),
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_session_memory",
            "description": (
                "读取当前会话更早的对话历史。仅在问题出现指代（如「它」「刚才那个」"
                "「上一条」）或需要延续上一轮结论、而上下文里的历史不够用时使用；"
                "不要用它替代课程资料检索。"
            ),
            "parameters": SessionMemoryArgs.model_json_schema(),
        },
    },
]


TOOL_ARG_MODELS: dict[str, type[BaseModel]] = {
    # 该注册表同时充当工具白名单，未注册的工具名一律拒绝执行。
    "search_course_materials": SearchMaterialsArgs,
    "list_course_documents": ListDocumentsArgs,
    "get_session_memory": SessionMemoryArgs,
}


def _list_documents(course_id: int, include_failed: bool) -> dict[str, Any]:
    """读取课程资料元数据，同时给出列表和统计。

    目录类问题和统计类问题本质是同一份元数据的两种问法，因此合并到一个工具里：
    一次查询同时返回资料列表与汇总数字，避免为「数量」再单独开一个工具。
    """
    db = SessionLocal()
    try:
        course = db.get(Course, course_id)
        if course is None:
            raise ValueError("课程不存在")

        documents = (
            db.query(Document)
            .filter(Document.course_id == course_id)
            .order_by(Document.id.desc())
            .all()
        )
        # 统计口径固定基于全部资料，不受 include_failed 影响，避免同一个问题两种答案。
        ready = [doc for doc in documents if doc.status == "SUCCESS"]
        visible = documents if include_failed else [doc for doc in documents if doc.status != "FAILED"]

        items = [
            {
                "document_id": int(doc.id),
                "filename": doc.filename,
                "file_type": doc.file_type,
                "status": doc.status,
                "chunk_count": int(doc.chunk_count or 0),
            }
            for doc in visible
        ]
        return {
            "course_id": int(course.id),
            "course_name": course.name,
            "documents": items,
            "count": len(items),
            "ready_count": len(ready),
            "chunk_count": sum(int(doc.chunk_count or 0) for doc in ready),
        }
    finally:
        db.close()


async def _read_session_memory(session_id: str, max_turns: int) -> dict[str, Any]:
    """读取当前会话最近若干轮消息。

    会话记忆存放在缓存数据库里，这里只读不写；读取失败时抛出明确的错误，
    由执行节点转成失败观察，让反思节点按「没有记忆可用」处理。
    """
    try:
        history = await session_service.get_history(session_id)
    except Exception as exc:
        raise ValueError(f"读取会话记忆失败：{exc}") from exc

    # 一轮包含用户消息和助手消息各一条，因此按 2 倍截取。
    recent = history[-max_turns * 2 :]
    items = [
        {
            "role": "user" if message.get("role") == "user" else "assistant",
            "content": str(message.get("content", ""))[:300],
        }
        for message in recent
    ]
    return {"items": items, "count": len(items), "max_turns": max_turns}


async def execute_tool(
    name: str,
    arguments: dict[str, Any] | None,
    course_id: int,
    session_id: str | None = None,
) -> dict[str, Any]:
    """校验并执行注册工具，返回结构化观察结果。

    模型提供的参数全部经过数据模型校验，课程标识和会话标识只来自可信服务端状态：
    模型无法指定要查哪门课，也无法指定要读哪个会话。
    """
    started = time.perf_counter()
    args = arguments or {}
    model = TOOL_ARG_MODELS.get(name)
    if model is None:
        # 拒绝模型生成的未注册工具名。
        raise ValueError(f"未注册的工具：{name}")

    try:
        parsed = model.model_validate(args)
    except ValidationError as exc:
        raise ValueError(f"工具参数校验失败：{exc}") from exc

    if name == "search_course_materials":
        payload = parsed.model_dump()
        top_k = int(payload.get("top_k") or settings.top_k)
        items = await rag_service.retrieve(course_id, payload["query"], top_k=top_k)
        summary = (
            f"检索到 {len(items)} 个片段，最高相似度 "
            f"{rag_service.best_score(items):.3f}"
        )
        data: dict[str, Any] = {
            "query": payload["query"],
            "top_k": top_k,
            "items": items,
        }
    elif name == "list_course_documents":
        payload = parsed.model_dump()
        data = await asyncio.to_thread(
            _list_documents,
            course_id,
            bool(payload.get("include_failed")),
        )
        summary = (
            f"课程《{data['course_name']}》共 {len(data['documents'])} 份资料，"
            f"可用 {data['ready_count']} 份，合计 {data['chunk_count']} 个片段"
        )
    elif name == "get_session_memory":
        if not session_id:
            raise ValueError("缺少会话标识，无法读取会话记忆")
        payload = parsed.model_dump()
        data = await _read_session_memory(session_id, int(payload["max_turns"]))
        summary = f"读取到最近 {data['count']} 条会话消息"
    else:
        raise ValueError(f"未实现的工具：{name}")

    return {
        # 统一观察结构使流程和界面无需为每个工具单独分支。
        "tool": name,
        "arguments": parsed.model_dump(),
        "ok": True,
        "summary": summary,
        "data": data,
        "error": None,
        "latency_ms": int((time.perf_counter() - started) * 1000),
    }


def fallback_plan(
    question: str,
    retry_count: int = 0,
    next_query: str | None = None,
) -> list[dict[str, Any]]:
    """工具调用不可用时生成安全的规则计划。"""
    normalized = (question or "").strip()
    # 目录类与统计类问题共用元数据工具，因此关键词合并到同一个分支。
    if any(
        token in normalized
        for token in (
            "哪些资料",
            "哪些文件",
            "资料列表",
            "文档列表",
            "课程概览",
            "多少份资料",
            "资料统计",
            "索引状态",
        )
    ):
        return [
            {
                "id": f"fallback_docs_{retry_count}",
                "name": "list_course_documents",
                "arguments": {"include_failed": False},
            }
        ]
    return [
        {
            "id": f"fallback_search_{retry_count}",
            "name": "search_course_materials",
            "arguments": {"query": next_query or normalized},
        }
    ]
