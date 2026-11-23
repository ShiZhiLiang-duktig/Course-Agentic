"""向量化服务抽象。

支持本地句向量模型和兼容通用协议的远程接口；远程服务按批量大小拆分请求。
"""

import asyncio
import logging
from collections.abc import Sequence

from app.core.config import settings

logger = logging.getLogger(__name__)


class EmbeddingService:
    """延迟初始化模型或客户端，并按输入顺序返回向量。"""

    def __init__(self) -> None:
        """初始化空的模型和客户端占位，等待首次使用时加载。"""
        self._local_model = None
        self._api_client = None

    def _embed_local(self, texts: Sequence[str]) -> list[list[float]]:
        """只加载一次本地模型，然后生成归一化向量。"""
        if self._local_model is None:
            try:
                from sentence_transformers import SentenceTransformer
            except ImportError as exc:
                raise RuntimeError(
                    "未安装 sentence-transformers。请执行 "
                    "`pip install -r requirements-embedding.txt`，"
                    "或在 .env 中把 EMBEDDING_PROVIDER 改为 openai。"
                ) from exc
            logger.info("加载本地 Embedding 模型：%s", settings.embedding_model)
            self._local_model = SentenceTransformer(settings.embedding_model)
        vectors = self._local_model.encode(
            list(texts),
            normalize_embeddings=True,
            batch_size=32,
            show_progress_bar=False,
        )
        return [v.tolist() for v in vectors]

    def _embed_api(self, texts: Sequence[str]) -> list[list[float]]:
        """按限制分批调用远程向量化接口。"""
        from openai import OpenAI

        if not settings.embedding_api_key:
            raise RuntimeError("EMBEDDING_API_KEY 未配置（EMBEDDING_PROVIDER=openai 时必填）")
        if self._api_client is None:
            self._api_client = OpenAI(
                api_key=settings.embedding_api_key,
                base_url=settings.embedding_base_url or None,
                timeout=60,
            )

        items = list(texts)
        batch_size = max(1, settings.embedding_batch_size)
        total = len(items)
        vectors: list[list[float]] = []

        # 部分服务商单次最多接收二十条文本，分批也能降低单次请求和重试压力。
        for start in range(0, total, batch_size):
            batch = items[start : start + batch_size]
            resp = self._api_client.embeddings.create(
                model=settings.embedding_model,
                input=batch,
            )
            # 服务商可能乱序返回结果，需要先按下标恢复输入顺序。
            ordered = sorted(
                resp.data, key=lambda item: getattr(item, "index", 0) or 0
            )
            if len(ordered) != len(batch):
                raise RuntimeError(
                    f"Embedding 返回数量不匹配：请求 {len(batch)} 条，返回 {len(ordered)} 条"
                )
            vectors.extend(item.embedding for item in ordered)
            logger.info("Embedding 进度 %s/%s", start + len(batch), total)

        return vectors

    def embed_texts(self, texts: Sequence[str]) -> list[list[float]]:
        """根据配置选择本地或远程向量化方式。"""
        if not texts:
            return []
        provider = settings.embedding_provider.lower()
        if provider == "local":
            return self._embed_local(texts)
        if provider == "openai":
            return self._embed_api(texts)
        raise RuntimeError(f"不支持的 EMBEDDING_PROVIDER: {provider}")

    async def aembed_texts(self, texts: Sequence[str]) -> list[list[float]]:
        """在线程中执行可能阻塞的模型或接口调用。"""
        return await asyncio.to_thread(self.embed_texts, texts)


embedding_service = EmbeddingService()
