"""服务端事件流格式化工具。"""

import json
from typing import Any


def sse_event(event: str, data: Any) -> str:
    """序列化一条命名事件，空行表示事件块结束。"""
    payload = json.dumps(data, ensure_ascii=False)
    return f"event: {event}\ndata: {payload}\n\n"


HEARTBEAT = ": ping\n\n"
