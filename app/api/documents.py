"""文档上传、状态查询、重建索引和删除接口。

上传接口只保存文件并发布后台任务，耗时的解析和向量化由后台进程处理。
"""

import asyncio
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile, status
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_current_user, require_teacher
from app.core.config import settings
from app.db.models import Course, Document, User
from app.db.session import get_db
from app.schemas.document import DocumentOut, PdfPreviewOut, RetrievalPreviewIn, RetrievalPreviewOut, IndexedPageOut
from app.services import cache_service, mq_service, vector_store
from app.services.embedding_service import embedding_service
from app.services.ingest_service import PdfPreviewLimit, preview_pdf
from app.services.permission_service import ensure_document_access, require_course_owner
from app.utils.files import save_upload

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["documents"])


_pdf_preview_slot = asyncio.Semaphore(1)
_PDF_PREVIEW_MAX_MB = 8
_PDF_PREVIEW_MAX_PAGES = 100


def _require_upload_course(course_id: int, db: Session, user: User) -> None:
    course = db.get(Course, course_id)
    if course is None:
        raise HTTPException(status_code=404, detail="课程不存在")
    if user.role != "ADMIN" and course.owner_id != user.id:
        raise HTTPException(status_code=403, detail="只能给自建课程上传资料")


@router.post("/courses/{course_id}/documents/pdf-preview", response_model=PdfPreviewOut)
async def preview_pdf_upload(
    course_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> dict:
    """检查所选文件，不写资料表、原件或索引队列。"""
    _require_upload_course(course_id, db, user)
    if Path(file.filename or "").suffix.lower() != ".pdf":
        raise HTTPException(status_code=400, detail="仅支持预检 PDF。")
    if _pdf_preview_slot.locked():
        raise HTTPException(status_code=429, detail="已有 PDF 正在检查，请稍后重试。")
    limit_mb = min(_PDF_PREVIEW_MAX_MB, settings.max_upload_mb)
    limit_bytes = limit_mb * 1024 * 1024
    async with _pdf_preview_slot:
        if file.size is not None and file.size > limit_bytes:
            raise HTTPException(status_code=413, detail=f"PDF 预检最多支持 {limit_mb} MB，可直接上传。")
        data = await file.read(limit_bytes + 1)
        if len(data) > limit_bytes:
            raise HTTPException(status_code=413, detail=f"PDF 预检最多支持 {limit_mb} MB，可直接上传。")
        if not data:
            raise HTTPException(status_code=400, detail="文件为空。")
        try:
            return await asyncio.to_thread(preview_pdf, data, _PDF_PREVIEW_MAX_PAGES)
        except PdfPreviewLimit as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=422, detail="无法读取该 PDF，请检查文件或换一份再试。") from exc


_retrieval_preview_slot = asyncio.Semaphore(1)


@router.post("/courses/{course_id}/documents/retrieval-preview", response_model=RetrievalPreviewOut, response_model_exclude_unset=True)
async def preview_retrieval(
    course_id: int,
    body: RetrievalPreviewIn,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> dict:
    """仅试查现有索引；不用会话、缓存或生成模型。"""
    _require_upload_course(course_id, db, user)
    question = body.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="请输入试查问题")
    docs = dict(db.query(Document.id, Document.filename).filter(
        Document.course_id == course_id, Document.status == "SUCCESS"
    ).all())
    expected = ({"expected_available": body.expected_document_id in docs}
                if body.expected_document_id is not None else {})
    if not docs or expected.get("expected_available") is False:
        return {"hits": [], "has_indexed_documents": bool(docs), **expected}
    if _retrieval_preview_slot.locked():
        raise HTTPException(status_code=429, detail="已有试查正在进行，请稍后重试")
    async with _retrieval_preview_slot:
        try:
            vectors = await embedding_service.aembed_texts([question])
            if len(vectors) != 1 or not vectors[0]:
                raise ValueError("missing question embedding")
            items = await asyncio.to_thread(
                vector_store.query, course_id, vectors[0], 5,
                existing_only=True, document_ids=list(docs),
            )
            hits = []
            for item in items[:5]:
                meta = item.get("metadata") or {}
                doc_id = meta.get("document_id")
                snippet = (item.get("text") or "").strip()
                if meta.get("course_id") != course_id or doc_id not in docs or not snippet:
                    continue
                page = meta.get("page")
                hits.append({"document_id": doc_id, "filename": docs[doc_id],
                             "page": page if type(page) is int and page > 0 else None,
                             "snippet": snippet[:600]})
            return {"hits": hits, "has_indexed_documents": True, **expected}
        except Exception as exc:
            raise HTTPException(status_code=503, detail="试查服务暂不可用，请稍后重试") from exc


@router.get("/courses/{course_id}/documents/{document_id}/indexed-page", response_model=IndexedPageOut)
def inspect_indexed_page(
    course_id: int,
    document_id: int,
    response: Response,
    page: int = Query(ge=1, le=1000000),
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> dict:
    """Owner/admin reads one original page of the current derived index, not the source PDF."""
    response.headers["Cache-Control"] = "no-store"
    headers = {"Cache-Control": "no-store"}

    def current_document():
        try:
            require_course_owner(db, user, course_id)
        except HTTPException as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail, headers=headers) from exc
        doc = db.get(Document, document_id)
        if doc is None or doc.course_id != course_id:
            raise HTTPException(status_code=404, detail="资料不存在", headers=headers)
        if doc.status != "SUCCESS" or doc.file_type not in ("pdf", "md"):
            raise HTTPException(status_code=409, detail="资料尚不可查阅，请刷新资料状态", headers=headers)
        return doc

    doc = current_document()
    filename = doc.filename
    version = (doc.updated_at, doc.chunk_count, doc.md5, doc.file_type, filename)
    coverage = "unknown"
    total = None
    if doc.file_type == "md":
        coverage, total = "markdown", 1
    elif doc.pdf_coverage is not None:
        record = doc.pdf_coverage
        # An older or corrupt coverage record is unknown, not evidence of indexed pages.
        n, indexed, ranges = record.total_pages, record.indexed_pages, record.skipped_ranges
        valid = type(n) is int and type(indexed) is int and 1 <= indexed <= n and isinstance(ranges, list)
        previous, missing, skipped = 0, 0, False
        if valid:
            for interval in ranges:
                if (not isinstance(interval, (tuple, list)) or len(interval) != 2 or
                        any(type(value) is not int for value in interval) or
                        not previous < interval[0] <= interval[1] <= n):
                    valid = False
                    break
                start, end = interval
                missing += end - start + 1
                previous = end
                skipped = skipped or start <= page <= end
        if valid and missing == n - indexed:
            total = n
            coverage = "recorded_skipped" if skipped else "recorded_indexed"
    if total is not None and page > total:
        raise HTTPException(status_code=422, detail="页码超出该资料的原始页数范围", headers=headers)

    try:
        result = vector_store.read_indexed_page(course_id, document_id, page)
    except Exception as exc:
        raise HTTPException(status_code=503, detail="索引查阅暂不可用，请稍后重试", headers=headers) from exc

    # End the read snapshot before looking again: MySQL repeatable-read otherwise
    # may hide a concurrent deletion or reindex. This does not lock or modify rows.
    db.rollback()
    current = current_document()
    if version != (current.updated_at, current.chunk_count, current.md5, current.file_type, current.filename):
        raise HTTPException(status_code=409, detail="资料索引已变化，请刷新后重试", headers=headers)
    return {"document_id": document_id, "filename": filename, "page": page,
            "total_pages": total, "coverage": coverage, **result}



@router.post(
    "/courses/{course_id}/documents",
    response_model=DocumentOut,
    status_code=status.HTTP_202_ACCEPTED,
)
async def upload_document(
    course_id: int,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> Document:
    """保存上传文件并提交异步入库任务。"""
    _require_upload_course(course_id, db, user)

    path, md5, size, file_type = await save_upload(file)

    # 使用文件摘要识别同一课程中的重复文件；失败文档允许重新上传。
    existing = (
        db.query(Document)
        .filter(Document.course_id == course_id, Document.md5 == md5)
        .filter(Document.status != "FAILED")
        .first()
    )
    if existing is not None:
        path.unlink(missing_ok=True)
        return existing

    doc = Document(
        course_id=course_id,
        filename=(file.filename or path.name)[:255],
        file_type=file_type,
        size=size,
        md5=md5,
        storage_path=str(path.resolve()),
        status="PENDING",
        created_by=user.id,
    )
    db.add(doc)
    db.commit()
    db.refresh(doc)

    try:
        # 消息中只传文档标识，后台任务再从数据库读取文件元数据。
        await mq_service.publish_document_task(doc.id)
    except Exception as exc:
        logger.exception("发送入库消息失败：%s", exc)
        doc.status = "FAILED"
        doc.error_msg = "消息队列不可用，请检查 RabbitMQ"
        db.commit()
        raise HTTPException(status_code=503, detail="消息队列不可用，文档已标记失败") from exc

    return doc


@router.get("/documents/{document_id}", response_model=DocumentOut)
def get_document(
    document_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> Document:
    """返回文档当前处理状态，供前端轮询。"""
    doc = db.get(Document, document_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="文档不存在")
    ensure_document_access(db, user, doc.course_id)
    return doc


@router.get("/courses/{course_id}/documents", response_model=list[DocumentOut])
def list_documents(
    course_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[Document]:
    """按时间倒序返回课程文档列表。"""
    ensure_document_access(db, user, course_id)
    return (
        db.query(Document)
        .options(selectinload(Document.pdf_coverage_record))
        .filter(Document.course_id == course_id)
        .order_by(Document.id.desc())
        .all()
    )


@router.post("/documents/{document_id}/reindex", response_model=DocumentOut)
async def reindex_document(
    document_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> Document:
    """重置入库状态并重新提交后台任务。"""
    doc = db.get(Document, document_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="文档不存在")
    course = db.get(Course, doc.course_id)
    if course is None:
        raise HTTPException(status_code=404, detail="课程不存在")
    if user.role != "ADMIN" and course.owner_id != user.id:
        raise HTTPException(status_code=403, detail="只能重建自建课程的文档")
    if doc.status in {"PENDING", "PROCESSING"}:
        raise HTTPException(status_code=409, detail="该文档已在索引队列中")

    # 只有看到同一个文档状态的一个请求可以提交重建，防止双击或并发重试。
    claimed = (
        db.query(Document)
        .filter(Document.id == document_id, Document.status == doc.status, Document.updated_at == doc.updated_at)
        .update({"status": "PENDING", "retry_count": 0, "error_msg": None}, synchronize_session=False)
    )
    if not claimed:
        db.rollback()
        raise HTTPException(status_code=409, detail="文档状态已变化，请刷新后重试")
    db.refresh(doc)
    claimed_at = doc.updated_at
    db.commit()

    try:
        await mq_service.publish_document_task(document_id)
    except Exception as exc:
        logger.exception("重新索引任务未获确认 document_id=%s", document_id)
        detail = "未能提交索引任务，可以重新索引"
        # 发布结果不明确时，不能覆盖已被 Worker 推进的状态。
        marked = (
            db.query(Document)
            .filter(Document.id == document_id, Document.status == "PENDING", Document.updated_at == claimed_at)
            .update({"status": "FAILED", "error_msg": detail}, synchronize_session=False)
        )
        db.commit()
        if marked:
            raise HTTPException(status_code=503, detail=detail) from exc
    refreshed = db.get(Document, document_id, populate_existing=True)
    if refreshed is None:
        raise HTTPException(status_code=404, detail="文档不存在")
    return refreshed


@router.delete("/documents/{document_id}")
async def delete_document(
    document_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> dict:
    """删除向量、原文件、元数据和课程缓存。"""
    doc = db.get(Document, document_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="文档不存在")
    require_course_owner(db, user, doc.course_id)
    try:
        # 向量数据库和关系型数据库无法共享事务，因此采用尽力删除并记录日志。
        await asyncio.to_thread(vector_store.delete_document, doc.id)
    except Exception:
        logger.exception("删除向量失败 document_id=%s", doc.id)
    try:
        from pathlib import Path

        Path(doc.storage_path).unlink(missing_ok=True)
    except Exception:
        logger.warning("删除文件失败：%s", doc.storage_path)
    course_id = doc.course_id
    db.delete(doc)
    db.commit()
    await cache_service.invalidate_course(course_id)
    return {"code": 0, "message": "已删除", "data": None}
