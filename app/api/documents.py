"""文档上传、状态查询、重建索引和删除接口。

上传接口只保存文件并发布后台任务，耗时的解析和向量化由后台进程处理。
"""

import asyncio
import logging

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_current_user, require_teacher
from app.db.models import Course, Document, User
from app.db.session import get_db
from app.schemas.document import DocumentOut
from app.services import cache_service, mq_service, vector_store
from app.utils.files import save_upload

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["documents"])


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
    course = db.get(Course, course_id)
    if course is None:
        raise HTTPException(status_code=404, detail="课程不存在")
    if user.role != "ADMIN" and course.owner_id != user.id:
        raise HTTPException(status_code=403, detail="只能给自建课程上传资料")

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
    # 当前只校验登录状态，严格课程成员权限仍待完善。
    doc = db.get(Document, document_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="文档不存在")
    return doc


@router.get("/courses/{course_id}/documents", response_model=list[DocumentOut])
def list_documents(
    course_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[Document]:
    """按时间倒序返回课程文档列表。"""
    # 当前接口校验登录状态，但尚未强制校验课程成员关系。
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
