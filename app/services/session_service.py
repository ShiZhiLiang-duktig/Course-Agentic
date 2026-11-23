"""基于缓存数据库的短期会话记忆。

关系型数据库保存会话元数据，实际消息正文保存在这里，以便快速读取和自动过期。
"""

import json
import logging

from redis.asyncio import Redis

from app.core.config import settings

logger = logging.getLogger(__name__)

_redis: Redis | None = None


def get_redis() -> Redis:
    """为当前进程创建可复用的异步缓存客户端。"""
    global _redis
    if _redis is None:
        _redis = Redis.from_url(settings.redis_url, decode_responses=True)
    return _redis


def _meta_key(session_id: str) -> str:
    """元数据键保存会话所属用户和课程。"""
    return f"chat:sess:{session_id}:meta"


def _msg_key(session_id: str) -> str:
    """消息键对应的列表保存用户和助手消息。"""
    return f"chat:sess:{session_id}:msgs"


async def ensure_session(session_id: str, user_id: int, course_id: int) -> None:
    """创建缓存会话，或拒绝用户和课程归属不一致的请求。"""
    r = get_redis()
    meta = await r.hgetall(_meta_key(session_id))
    if meta:
        if int(meta.get("user_id", 0)) != int(user_id):
            raise PermissionError("会话不属于当前用户")
        if int(meta.get("course_id", 0)) != int(course_id):
            raise PermissionError("会话不属于当前课程")
        return
    key = _meta_key(session_id)
    await r.hset(key, mapping={"user_id": user_id, "course_id": course_id})
    await r.expire(key, settings.session_ttl)


async def append_message(session_id: str, role: str, content: str) -> None:
    """追加一条消息，裁剪旧轮次并刷新过期时间。"""
    r = get_redis()
    key = _msg_key(session_id)
    await r.rpush(key, json.dumps({"role": role, "content": content}, ensure_ascii=False))
    # 只保留最近若干轮，每轮包含一条用户消息和一条助手消息。
    await r.ltrim(key, -settings.max_history_turns * 2, -1)
    await r.expire(key, settings.session_ttl)
    await r.expire(_meta_key(session_id), settings.session_ttl)


async def get_history(session_id: str) -> list[dict]:
    """读取并解析最近的消息记录。"""
    r = get_redis()
    raw = await r.lrange(_msg_key(session_id), -settings.max_history_turns * 2, -1)
    history: list[dict] = []
    for item in raw:
        try:
            history.append(json.loads(item))
        except json.JSONDecodeError:
            continue
    return history


async def clear_session(session_id: str) -> None:
    """删除一个会话的元数据和消息。"""
    r = get_redis()
    await r.delete(_msg_key(session_id), _meta_key(session_id))


async def ping() -> bool:
    """检查缓存数据库是否可用，异常时不影响健康检查接口返回。"""
    try:
        return bool(await get_redis().ping())
    except Exception:
        return False
