"""会话管理与智能体流式问答接口。

本模块连接接口请求、缓存会话、流程编排和问答记录持久化。
"""

import asyncio
import logging
import time
from collections.abc import AsyncIterator
from datetime import timezone
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.core.config import settings
from app.db.models import ChatSession, Course, QARecord, User
from app.db.session import SessionLocal, get_db
from app.graph import workflow
from app.schemas.chat import (
    ChatRequest, QAHistoryItem, QAHistoryPage, QAHistorySearch, QAHistorySource,
    SessionCreate, SessionOut,
)
from app.services import cache_service, permission_service, session_service
from app.utils.sse import sse_event

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["chat"])

SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
}


def _persist_qa(
    session_id: str,
    user_id: int,
    course_id: int,
    question: str,
    rewritten_question: str | None,
    answer: str,
    sources: list[dict],
    cache_hit: bool,
    latency_ms: int,
) -> int:
    """使用独立短生命周期数据库会话保存一次完整回答。

    流式生成器可能晚于接口依赖结束，因此这里重新创建数据库会话。
    """
    db = SessionLocal()
    try:
        record = QARecord(
            session_id=session_id,
            user_id=user_id,
            course_id=course_id,
            question=question,
            rewritten_question=rewritten_question,
            answer=answer,
            sources_json=sources or [],
            cache_hit=1 if cache_hit else 0,
            latency_ms=latency_ms,
        )
        db.add(record)
        db.commit()
        db.refresh(record)
        return int(record.id)
    finally:
        db.close()


@router.post("/chat/sessions", response_model=SessionOut)
async def create_session(
    body: SessionCreate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> ChatSession:
    """创建持久化会话元数据，并初始化缓存作用域。"""
    # 建会话同样要校验课程成员身份，否则可以用会话接口探测任意课程。
    course = permission_service.ensure_course_access(db, user, body.course_id)
    session = ChatSession(
        id=str(uuid4()),
        user_id=user.id,
        course_id=body.course_id,
        title=(body.title or "新会话")[:100],
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    await session_service.ensure_session(session.id, user.id, body.course_id)
    return session


@router.get("/chat/sessions", response_model=list[SessionOut])
def list_sessions(
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[ChatSession]:
    """返回当前用户最近的会话列表。"""
    return (
        db.query(ChatSession)
        .filter(ChatSession.user_id == user.id)
        .order_by(ChatSession.created_at.desc())
        .limit(50)
        .all()
    )


@router.get("/chat/sessions/{session_id}/messages")
async def list_messages(
    session_id: str,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """校验会话归属后读取缓存中的历史消息。"""
    session = db.get(ChatSession, session_id)
    if session is None or session.user_id != user.id:
        raise HTTPException(status_code=404, detail="会话不存在")
    history = await session_service.get_history(session_id)
    return {"code": 0, "message": "ok", "data": history}


@router.post("/courses/{course_id}/qa-history/search", response_model=QAHistoryPage)
def search_qa_history(
    course_id: int,
    body: QAHistorySearch,
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> QAHistoryPage:
    """只回看当前账号在仍可访问的课程中完成的问答，不查询缓存或重新生成。"""
    permission_service.ensure_course_access(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    query = db.query(QARecord).filter(QARecord.user_id == user.id, QARecord.course_id == course_id)
    if body.before_id is not None:
        before_id = int(body.before_id)
        if before_id > 2**63 - 1:
            raise HTTPException(status_code=422, detail="分页游标无效")
        query = query.filter(QARecord.id < before_id)
    keyword = body.query.strip()
    if keyword:
        # 百分号、下划线等按用户输入的字面值匹配，而不是 SQL 通配。
        query = query.filter(QARecord.question.contains(keyword, autoescape=True))
    rows = query.order_by(QARecord.id.desc()).limit(11).all()

    def snapshot(row: QARecord) -> QAHistoryItem:
        sources = []
        for entry in row.sources_json if isinstance(row.sources_json, list) else []:
            # 保留每项的位置，使历史答案中的 [n] 与旧来源编号一致。
            entry = entry if isinstance(entry, dict) else {}
            filename = entry.get("filename")
            page = entry.get("page")
            sources.append(QAHistorySource(
                filename=filename if isinstance(filename, str) and filename.strip() else "未知来源",
                page=page if type(page) is int and page > 0 else None,
            ))
        created_at = row.created_at
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        return QAHistoryItem(
            id=str(row.id), question=row.question, answer=row.answer, sources=sources,
            created_at=created_at,
        )

    return QAHistoryPage(
        items=[snapshot(row) for row in rows[:10]],
        next_before_id=str(rows[9].id) if len(rows) > 10 else None,
    )


async def _cached_stream(
    session_id: str,
    user_id: int,
    course_id: int,
    question: str,
    cached: dict,
) -> AsyncIterator[str]:
    """直接回放热点缓存答案，不进入流程编排。

    即使未调用模型，也会保存问答记录并补全会话消息。
    """
    started = time.perf_counter()
    answer = str(cached.get("answer", ""))
    sources = cached.get("sources") or []
    yield sse_event("meta", {"session_id": session_id, "cache_hit": True})
    yield sse_event(
        "plan",
        {
            "intent": "cache",
            "steps": [],
            "summary": "命中课程热点缓存",
            "source": "cache",
            "retry": 0,
        },
    )
    yield sse_event("token", {"content": answer})
    yield sse_event("sources", sources)
    latency = int((time.perf_counter() - started) * 1000)
    qa_id = await asyncio.to_thread(
        _persist_qa, session_id, user_id, course_id, question, question, answer, sources, True, latency
    )
    await session_service.append_message(session_id, "user", question)
    await session_service.append_message(session_id, "assistant", answer)
    yield sse_event(
        "done",
        {
            "qa_id": qa_id,
            "latency_ms": latency,
            "cache_hit": True,
            "intent": "cache",
            "retry_count": 0,
            "plan_source": "cache",
        },
    )


async def _live_stream(
    session_id: str,
    user_id: int,
    course_id: int,
    question: str,
    history: list[dict],
) -> AsyncIterator[str]:
    """执行智能体流程，并将过程事件转换为服务端推送事件。"""
    started = time.perf_counter()
    yield sse_event("meta", {"session_id": session_id, "cache_hit": False})

    # 初始流程状态。节点会合并列表字段，跳数预算用于限制检索循环。
    state = {
        "session_id": session_id,
        "user_id": user_id,
        "course_id": course_id,
        "question": question,
        "history": history,
        # 拆解结果由 decompose 节点写入，先给空列表保证节点读到的结构稳定。
        "sub_questions": [],
        "observations": [],
        "evidence": [],
        "agent_trace": [],
        "retry_count": 0,
        "hop": 0,
        "max_retries": settings.agent_max_retries,
        "max_hops": settings.agent_max_retries,
    }
    parts: list[str] = []
    sources: list[dict] = []
    final_state: dict = {}

    try:
        async for event in workflow.astream_events(state):
            etype = event.get("type")
            if etype == "token":
                text = str(event.get("content", ""))
                if text:
                    parts.append(text)
                    yield sse_event("token", {"content": text})
            elif etype in {"decompose", "plan", "tool_start", "tool_result", "reflection"}:
                # 过程事件立即转发，使界面能在正文出现前展示智能体动作。
                yield sse_event(etype, event)
            elif etype == "sources":
                sources = event.get("sources") or []
            elif etype == "final":
                final_state = event.get("state") or {}
    except asyncio.CancelledError:
        logger.info("客户端断开，已生成部分内容")
        raise
    except Exception as exc:
        logger.exception("回答生成失败：%s", exc)
        error_message = "生成失败，请稍后重试"
        yield sse_event("error", {"message": error_message})
        # 失败轮次不写入问答记录或会话记忆，重试仍基于上一次完整对话。
        yield sse_event("done", {
            "qa_id": None,
            "latency_ms": int((time.perf_counter() - started) * 1000),
            "cache_hit": False,
            "error": error_message,
        })
        return

    # 兜底可能只在最终状态中给出完整答案，不产生文本分片。
    answer = "".join(parts).strip() or str(final_state.get("answer", "")).strip()
    if not sources:
        sources = final_state.get("sources") or []
    if not answer:
        answer = "抱歉，当前无法回答，请稍后再试。"
        yield sse_event("token", {"content": answer})

    yield sse_event("sources", sources)

    latency = int((time.perf_counter() - started) * 1000)
    rewritten = str(final_state.get("rewritten_question") or question)
    qa_id = await asyncio.to_thread(
        _persist_qa, session_id, user_id, course_id, question, rewritten, answer, sources, False, latency
    )
    await session_service.append_message(session_id, "user", question)
    await session_service.append_message(session_id, "assistant", answer)
    # 仅成功且带引用的回答写入热点缓存；澄清和兜底没有引用，天然不会进缓存。
    if answer and sources:
        await cache_service.set_hot(course_id, question, answer, sources)

    yield sse_event(
        "done",
        {
            "qa_id": qa_id,
            "latency_ms": latency,
            "cache_hit": False,
            "error": None,
            "intent": final_state.get("intent", "qa"),
            "retry_count": final_state.get("retry_count", 0),
            "hop": final_state.get("hop", final_state.get("retry_count", 0)),
            "sub_question_count": len(final_state.get("sub_questions") or []),
            "plan_source": final_state.get("plan_source", "unknown"),
        },
    )


@router.post("/chat/stream")
async def chat_stream(
    body: ChatRequest,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """校验访问权限，选择缓存或实时链路，并返回流式响应。"""
    # 课程范围必须由服务端判定：非课程成员一律拒绝，避免越权检索他人课程资料。
    permission_service.ensure_course_access(db, user, body.course_id)

    session_id = body.session_id
    if session_id:
        # 会话标识本身不可信，必须先校验用户归属和课程范围。
        session = db.get(ChatSession, session_id)
        if session is None or session.user_id != user.id:
            raise HTTPException(status_code=403, detail="会话不存在或无权访问")
        if session.course_id != body.course_id:
            raise HTTPException(status_code=400, detail="会话与课程不匹配")
    else:
        session_id = str(uuid4())
        session = ChatSession(
            id=session_id,
            user_id=user.id,
            course_id=body.course_id,
            title=body.question[:20],
        )
        db.add(session)
        db.commit()

    try:
        await session_service.ensure_session(session_id, user.id, body.course_id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    # 缓存命中会跳过规划和工具调用；缓存内容已按课程隔离，并随资料更新失效。
    cached = await cache_service.get_hot(body.course_id, body.question)
    if cached:
        return StreamingResponse(
            _cached_stream(session_id, user.id, body.course_id, body.question, cached),
            media_type="text/event-stream",
            headers=SSE_HEADERS,
        )

    # 只把最近一轮对话放进流程状态：多跳重试时提示词不会随历史线性增长，
    # 更早的上下文交给 get_session_memory 工具按需回捞。
    history = (await session_service.get_history(session_id))[-2:]
    return StreamingResponse(
        _live_stream(session_id, user.id, body.course_id, body.question, history),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )
