"""独立运行的文档入库后台任务进程。"""

import asyncio
import logging

from app.core.logging import setup_logging
from app.services.ingest_service import process_document
from app.services.mq_service import consume


async def main() -> None:
    """持续运行消息消费者，并在连接失败后自动重连。"""
    setup_logging("INFO")
    logger = logging.getLogger(__name__)
    while True:
        try:
            await consume(process_document)
        except Exception as exc:
            # 健壮连接会处理短暂断线；外层循环处理逃逸出的严重连接异常。
            logger.exception("Worker 断开，5 秒后重连：%s", exc)
            await asyncio.sleep(5)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
