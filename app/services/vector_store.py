"""向量数据库访问。

向量库保存课程片段和元数据，属于派生索引；关系型数据库仍是业务事实来源，
索引可以从原始文件重新构建。
"""

import logging
from typing import Any

import chromadb
from chromadb.config import Settings as ChromaSettings

from app.core.config import settings

logger = logging.getLogger(__name__)

_client: Any = None


def get_client() -> Any:
    """每个进程创建一个可复用向量库客户端。"""
    global _client
    if _client is None:
        _client = chromadb.HttpClient(
            host=settings.chroma_host,
            port=settings.chroma_port,
            settings=ChromaSettings(anonymized_telemetry=False),
        )
    return _client


def get_collection():
    """返回配置的集合，首次使用时自动创建。"""
    return get_client().get_or_create_collection(
        name=settings.chroma_collection,
        metadata={"hnsw:space": "cosine"},
    )


def delete_document(document_id: int) -> None:
    """重建索引前删除某个文档的全部片段。"""
    try:
        get_collection().delete(where={"document_id": document_id})
    except Exception as exc:  # 空集合或不存在时忽略
        logger.warning("删除向量失败 document_id=%s: %s", document_id, exc)


def add_chunks(
    document_id: int,
    course_id: int,
    filename: str,
    chunks: list[dict],
    embeddings: list[list[float]],
) -> None:
    """分批写入片段文本、向量和引用元数据。"""
    if not chunks:
        return
    collection = get_collection()
    ids = [f"doc_{document_id}_chunk_{i}" for i in range(len(chunks))]
    documents = [c["text"] for c in chunks]
    # 这些字段用于课程隔离、来源展示、去重和可重复索引。
    metadatas = [
        {
            "course_id": int(course_id),
            "document_id": int(document_id),
            "filename": filename,
            "chunk_index": i,
            "page": int(c.get("page", 1)),
        }
        for i, c in enumerate(chunks)
    ]
    # 分批写，避免单次请求过大
    batch = 64
    for start in range(0, len(ids), batch):
        end = start + batch
        collection.add(
            ids=ids[start:end],
            documents=documents[start:end],
            embeddings=embeddings[start:end],
            metadatas=metadatas[start:end],
        )


def query(course_id: int, query_embedding: list[float], top_k: int, *, existing_only: bool = False, document_ids: list[int] | None = None) -> list[dict[str, Any]]:
    """在指定课程内检索，并将余弦距离转换为零到一的相似度。"""
    if document_ids is not None and not document_ids:
        return []
    collection = (get_client().get_collection(name=settings.chroma_collection)
                  if existing_only else get_collection())
    where = {"course_id": int(course_id)}
    if document_ids is not None:
        where = {"$and": [where, {"document_id": {"$in": document_ids}}]}
    result = collection.query(
        query_embeddings=[query_embedding],
        n_results=top_k,
        where=where,
        include=["documents", "metadatas", "distances"],
    )
    items: list[dict[str, Any]] = []
    documents = (result.get("documents") or [[]])[0]
    metadatas = (result.get("metadatas") or [[]])[0]
    distances = (result.get("distances") or [[]])[0]
    for text, meta, distance in zip(documents, metadatas, distances):
        # 余弦距离通常在零到二之间，这里限制到零到一，便于阈值判断和展示。
        score = max(0.0, min(1.0, 1.0 - float(distance)))
        items.append({"text": text, "metadata": meta or {}, "score": score})
    return items


def heartbeat() -> bool:
    """检查向量库是否可用，异常时不影响健康检查接口返回。"""
    try:
        get_client().heartbeat()
        return True
    except Exception:
        return False


def reset_collection() -> None:
    """向量模型变化后删除并重建集合。"""
    try:
        get_client().delete_collection(settings.chroma_collection)
    except Exception:
        pass
    get_collection()
