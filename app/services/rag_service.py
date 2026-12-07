"""检索、证据合并、提示词上下文和引用工具。"""

import asyncio
import re
from typing import Any

from app.core.config import settings
from app.services import vector_store
from app.services.embedding_service import embedding_service


async def retrieve(
    course_id: int,
    question: str,
    top_k: int | None = None,
) -> list[dict]:
    """将问题向量化，并从向量库检索当前课程的片段。"""
    vectors = await embedding_service.aembed_texts([question])
    if not vectors:
        return []
    return await asyncio.to_thread(
        vector_store.query,
        course_id,
        vectors[0],
        top_k or settings.top_k,
    )


def best_score(items: list[dict]) -> float:
    """返回检索结果中的最高相似度。"""
    return max((float(item.get("score", 0.0)) for item in items), default=0.0)


def _source_groups(items: list[dict]) -> list[list[dict]]:
    """按首次命中的顺序分组；缺少可靠定位信息的片段不合并。"""
    groups: dict[tuple, list[dict]] = {}
    for index, item in enumerate(items):
        meta = item.get("metadata") or {}
        document_id, page = meta.get("document_id"), meta.get("page")
        key = (
            ("page", document_id, page)
            if document_id is not None and page is not None
            else ("chunk", index)
        )
        groups.setdefault(key, []).append(item)
    return list(groups.values())


def build_context(items: list[dict]) -> str:
    """同一页的所有片段共享一个引用号，编号与来源列表一致。"""
    blocks = []
    for idx, group in enumerate(_source_groups(items), start=1):
        meta = group[0].get("metadata") or {}
        text = "\n\n".join(item.get("text") or "" for item in group)
        blocks.append(
            f"[{idx}] 来源：{meta.get('filename') or '未知文档'}"
            f"（第 {meta.get('page') or '?'} 页）\n{text}"
        )
    return "\n\n".join(blocks)


def merge_evidence(
    current: list[dict[str, Any]],
    incoming: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """按文档、页码和片段标识合并证据，并保留最高分。"""
    merged: dict[tuple[Any, Any, Any], dict[str, Any]] = {}
    for item in [*current, *incoming]:
        meta = item.get("metadata") or {}
        key = (
            meta.get("document_id"),
            meta.get("page"),
            meta.get("chunk_index"),
        )
        previous = merged.get(key)
        if previous is None or float(item.get("score", 0.0)) > float(
            previous.get("score", 0.0)
        ):
            merged[key] = item
    # 高分证据排在前面，便于后续限制提示词长度时优先保留。
    return sorted(
        merged.values(),
        key=lambda item: float(item.get("score", 0.0)),
        reverse=True,
    )


def expand_query(question: str, retry_count: int) -> str:
    """反思模型不可用时构建固定的重试检索问题。"""
    text = re.sub(r"\s+", " ", question).strip()
    hints = [
        "定义 原理 关键概念 示例",
        "相关章节 步骤 注意事项 常见问题",
        "原文依据 对比 易错点 总结",
    ]
    hint = hints[min(max(retry_count - 1, 0), len(hints) - 1)]
    return f"{text} {hint}".strip()


def evidence_digest(items: list[dict], limit: int = 3, chars: int = 80) -> str:
    """生成已命中证据的短摘要，供下一跳检索参考。

    多跳检索的价值在于「围绕已命中的概念继续追问」，因此需要把上一跳拿到了
    什么告诉模型；只截取片段开头，避免把完整证据再塞进一次上下文。
    """
    lines: list[str] = []
    for index, item in enumerate(items[:limit], start=1):
        meta = item.get("metadata") or {}
        text = re.sub(r"\s+", " ", str(item.get("text", ""))).strip()[:chars]
        if not text:
            continue
        lines.append(
            f"[{index}] {meta.get('filename', '未知资料')} 第 {meta.get('page', '?')} 页：{text}"
        )
    return "\n".join(lines)


def summarize_observations(observations: list[dict[str, Any]]) -> str:
    """将结构化工具观察转换为简洁的生成上下文。"""
    lines: list[str] = []
    for observation in observations:
        tool = observation.get("tool", "unknown")
        data = observation.get("data") or {}
        if not observation.get("ok"):
            lines.append(f"- 工具 {tool} 执行失败：{observation.get('error') or '未知错误'}")
            continue
        if tool == "list_course_documents":
            documents = data.get("documents") or []
            names = "、".join(
                str(doc.get("filename", "未命名资料")) for doc in documents[:10]
            )
            # 列表与统计来自同一个工具，所以这里一并写进生成上下文，
            # 让模型既能回答「有哪些资料」，也能回答「一共多少份」。
            lines.append(
                f"- 课程《{data.get('course_name', '未知课程')}》资料列表："
                f"{names or '当前没有可查询资料'}；"
                f"共 {len(documents)} 份，可用 {data.get('ready_count', 0)} 份，"
                f"片段 {data.get('chunk_count', 0)} 个"
            )
        elif tool == "get_session_memory":
            items = data.get("items") or []
            turns = "；".join(
                f"{'用户' if item.get('role') == 'user' else '助手'}：{item.get('content', '')}"
                for item in items[-6:]
            )
            lines.append(f"- 会话记忆：{turns or '没有可用的历史消息'}")
        elif tool == "search_course_materials":
            lines.append(
                f"- 检索查询「{data.get('query', '')}」："
                f"返回 {len(data.get('items') or [])} 个片段"
            )
    return "\n".join(lines)


def build_sources(items: list[dict]) -> list[dict]:
    """按提示词引用号的顺序返回来源。[n] 对应列表的第 n 项。"""
    sources = []
    for group in _source_groups(items):
        item = group[0]
        meta = item.get("metadata") or {}
        sources.append(
            {
                "document_id": meta.get("document_id"),
                "filename": meta.get("filename"),
                "page": meta.get("page"),
                "score": round(float(item.get("score", 0.0)), 4),
            }
        )
    return sources
