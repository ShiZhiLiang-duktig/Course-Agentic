"""文档解析、切分、向量化和入库状态流转。"""

import asyncio
import logging
from pathlib import Path

from langchain_text_splitters import RecursiveCharacterTextSplitter
from pypdf import PdfReader

from app.core.config import settings
from app.db.models import Document, DocumentPdfCoverage
from app.db.session import SessionLocal
from app.services import cache_service, vector_store
from app.services.embedding_service import embedding_service

logger = logging.getLogger(__name__)


class IngestError(Exception):
    """携带文档标识和已持久化重试次数，供消息消费者判断重试。"""

    def __init__(self, document_id: int, retry_count: int, message: str):
        """保存入库上下文，供队列重试逻辑使用。"""
        super().__init__(message)
        self.document_id = document_id
        self.retry_count = retry_count


def _splitter() -> RecursiveCharacterTextSplitter:
    """优先按段落和句子切分，再退化为字符切分。"""
    return RecursiveCharacterTextSplitter(
        chunk_size=settings.chunk_size,
        chunk_overlap=settings.chunk_overlap,
        length_function=len,
        separators=["\n\n", "\n", "。", "！", "？", "；", "，", " ", ""],
    )


def _clean(text: str) -> str:
    """清理提取文本，同时保留行级结构。"""
    return "\n".join(line.strip() for line in text.splitlines() if line.strip())


def _pdf_pieces(reader: PdfReader, splitter: RecursiveCharacterTextSplitter):
    for page_no, page in enumerate(reader.pages, start=1):
        text = _clean(page.extract_text() or "")
        if text:
            pieces = [piece.strip() for piece in splitter.split_text(text) if piece.strip()]
            if pieces:
                yield page_no, pieces


class PdfPreviewLimit(ValueError):
    """PDF 不符合预检范围，但可按常规流程上传。"""


def preview_pdf(data: bytes, max_pages: int) -> dict:
    """读取文本覆盖，不保存全文或创建索引。"""
    from io import BytesIO

    reader = PdfReader(BytesIO(data))
    if reader.is_encrypted:
        raise PdfPreviewLimit("无法检查加密的 PDF，请选择无需密码的副本。")
    total = len(reader.pages)
    if not total:
        raise PdfPreviewLimit("PDF 没有可检查的页面。")
    if total > max_pages:
        raise PdfPreviewLimit(f"预检最多支持 {max_pages} 页，可跳过检查并直接上传。")
    pages = {page for page, _ in _pdf_pieces(reader, _splitter())}
    return {"total_pages": total, "text_pages": len(pages), "skipped_ranges": _missing_ranges(pages, total)}


def _extract(path: Path, file_type: str) -> tuple[list[dict], int | None]:
    """返回带页码元数据的文本片段，供后续引用使用。"""
    splitter = _splitter()
    chunks: list[dict] = []
    total_pages = None

    if file_type == "pdf":
        reader = PdfReader(str(path))
        total_pages = len(reader.pages)
        for page_no, pieces in _pdf_pieces(reader, splitter):
            chunks.extend({"text": piece, "page": page_no} for piece in pieces)
    elif file_type == "md":
        text = _clean(path.read_text(encoding="utf-8", errors="ignore"))
        for piece in splitter.split_text(text):
            piece = piece.strip()
            if piece:
                chunks.append({"text": piece, "page": 1})
    else:
        raise ValueError(f"不支持的文件类型：{file_type}")

    return chunks, total_pages


def extract_chunks(path: Path, file_type: str) -> list[dict]:
    """返回带原始页码的片段，保留现有调用接口。"""
    return _extract(path, file_type)[0]


def _coverage(chunks: list[dict], total_pages: int) -> tuple[int, list[list[int]]]:
    indexed = {chunk["page"] for chunk in chunks}
    return len(indexed), _missing_ranges(indexed, total_pages)


def _missing_ranges(indexed: set[int], total_pages: int) -> list[list[int]]:
    skipped: list[list[int]] = []
    for page in range(1, total_pages + 1):
        if page in indexed:
            continue
        if skipped and skipped[-1][1] == page - 1:
            skipped[-1][1] = page
        else:
            skipped.append([page, page])
    return skipped


async def process_document(document_id: int) -> None:
    """将一个文档从待处理、处理中推进到成功或失败。"""
    db = SessionLocal()
    try:
        doc = db.get(Document, document_id)
        if not doc:
            logger.warning("文档不存在：%s", document_id)
            return
        if doc.status == "SUCCESS":
            logger.info("文档已处理成功，跳过：%s", document_id)
            return

        doc.status = "PROCESSING"
        doc.error_msg = None
        db.commit()

        path = Path(doc.storage_path)
        if not path.exists():
            raise FileNotFoundError(f"文件不存在：{path}")

        # 文档解析和本地向量化可能阻塞，放入线程执行。
        chunks, total_pages = await asyncio.to_thread(_extract, path, doc.file_type)
        if not chunks:
            raise ValueError("文档没有解析出可用文本（可能是扫描件）")

        embeddings = await embedding_service.aembed_texts([c["text"] for c in chunks])
        # 先删除旧向量，避免重建后残留重复标识或旧内容。
        await asyncio.to_thread(vector_store.delete_document, doc.id)
        await asyncio.to_thread(
            vector_store.add_chunks,
            doc.id,
            doc.course_id,
            doc.filename,
            chunks,
            embeddings,
        )

        if total_pages is not None:
            indexed_pages, skipped_ranges = _coverage(chunks, total_pages)
            coverage = doc.pdf_coverage_record
            if coverage is None:
                coverage = doc.pdf_coverage_record = DocumentPdfCoverage()
            coverage.total_pages = total_pages
            coverage.indexed_pages = indexed_pages
            coverage.skipped_ranges = skipped_ranges

        doc.status = "SUCCESS"
        doc.chunk_count = len(chunks)
        doc.error_msg = None
        db.commit()
        await cache_service.invalidate_course(doc.course_id)
        logger.info("文档入库成功 document_id=%s chunks=%s", doc.id, len(chunks))
    except Exception as exc:
        logger.exception("文档入库失败 document_id=%s", document_id)
        db.rollback()
        try:
            # 保存失败原因和重试次数，供界面展示和消息消费者决策。
            doc = db.get(Document, document_id)
            if doc:
                doc.status = "FAILED"
                doc.retry_count = (doc.retry_count or 0) + 1
                doc.error_msg = str(exc)[:900]
                db.commit()
                raise IngestError(document_id, doc.retry_count, str(exc)) from exc
        except IngestError:
            raise
        except Exception:
            logger.exception("更新失败状态时出错")
        raise IngestError(document_id, 99, str(exc)) from exc
    finally:
        db.close()
