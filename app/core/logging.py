"""接口进程和后台任务进程共用的日志配置。"""

import logging
import sys


def setup_logging(level: str = "INFO") -> None:
    """配置控制台日志，并降低第三方库的日志噪声。"""
    logging.basicConfig(
        level=level,
        format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
        handlers=[logging.StreamHandler(sys.stdout)],
        force=True,
    )
    # 第三方库日志降噪
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("chromadb").setLevel(logging.WARNING)
    logging.getLogger("urllib3").setLevel(logging.WARNING)
