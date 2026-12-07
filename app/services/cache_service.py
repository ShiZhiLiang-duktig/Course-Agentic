"""热点答案缓存。

缓存按课程和规范化问题保存完整答案与引用，与会话短期记忆分离。
"""

import hashlib
import json
import logging
import re

from app.core.config import settings
from app.services.session_service import get_redis

logger = logging.getLogger(__name__)


def _normalize(question: str) -> str:
    """生成缓存键前统一大小写和空白字符。"""
    text = question.strip().lower()
    return re.sub(r"\s+", " ", text)


def _key(course_id: int, question: str) -> str:
    """构建带课程范围的键，避免相同问题跨课程命中。"""
    digest = hashlib.sha1(_normalize(question).encode("utf-8")).hexdigest()
    # 不重放使用旧版片段编号的答案；课程清理的通配符仍可命中两个版本。
    return f"qa:hot:{course_id}:v2:{digest}"


async def get_hot(course_id: int, question: str) -> dict | None:
    """返回缓存答案；未命中或缓存异常时返回空值。"""
    try:
        raw = await get_redis().get(_key(course_id, question))
        return json.loads(raw) if raw else None
    except Exception as exc:
        logger.warning("读取热点缓存失败：%s", exc)
        return None


async def set_hot(course_id: int, question: str, answer: str, sources: list[dict]) -> None:
    """写入带短过期时间的答案，缓存失败不影响主流程。"""
    try:
        payload = json.dumps({"answer": answer, "sources": sources}, ensure_ascii=False)
        await get_redis().set(_key(course_id, question), payload, ex=settings.hot_cache_ttl)
    except Exception as exc:
        logger.warning("写入热点缓存失败：%s", exc)


async def invalidate_course(course_id: int) -> None:
    """课程知识库变化后删除该课程的全部热点答案。"""
    try:
        r = get_redis()
        async for key in r.scan_iter(match=f"qa:hot:{course_id}:*"):
            await r.delete(key)
    except Exception as exc:
        logger.warning("清理课程缓存失败：%s", exc)
