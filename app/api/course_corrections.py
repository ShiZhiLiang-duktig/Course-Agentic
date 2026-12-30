"""Course-scoped correction publication, browsing and withdrawal."""
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_teacher
from app.db.models import CourseCorrection, User
from app.db.session import get_db
from app.schemas.course_correction import CorrectionOut, CorrectionPage, CorrectionPublishIn, CorrectionPublishOut
from app.services.permission_service import ensure_course_access, require_course_owner

router = APIRouter(prefix="/api/courses/{course_id}/corrections", tags=["course-corrections"])
PAGE_SIZE = 20


@router.get("", response_model=CorrectionPage)
def list_course_corrections(
    course_id: int, response: Response, before_id: UUID | None = None,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    ensure_course_access(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    query = db.query(CourseCorrection).filter(
        CourseCorrection.course_id == course_id, CourseCorrection.withdrawn_at.is_(None),
    )
    if before_id is not None:
        # Withdrawn pages remain valid cursors; a foreign-course identifier never scopes this query.
        cursor = db.query(CourseCorrection).filter_by(course_id=course_id, id=str(before_id)).first()
        if cursor is None:
            raise HTTPException(status_code=422, detail="分页位置无效，请刷新")
        query = query.filter(or_(
            CourseCorrection.published_at < cursor.published_at,
            and_(CourseCorrection.published_at == cursor.published_at, CourseCorrection.id < cursor.id),
        ))
    rows = query.order_by(CourseCorrection.published_at.desc(), CourseCorrection.id.desc()).limit(PAGE_SIZE + 1).all()
    return {
        "items": rows[:PAGE_SIZE],
        "next_before_id": rows[PAGE_SIZE - 1].id if len(rows) > PAGE_SIZE else None,
    }


@router.post("", response_model=CorrectionPublishOut)
def publish_course_correction(
    course_id: int, body: CorrectionPublishIn, response: Response,
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    title, content = body.title.strip(), body.body.strip()
    if not title or not content:
        raise HTTPException(status_code=422, detail="标题和勘误正文不能为空")
    identifier, publisher = str(body.request_id), user.id

    def existing_response(prior):
        if (prior.course_id != course_id or prior.publisher_id != publisher or
                prior.title != title or prior.body != content):
            raise HTTPException(status_code=409, detail="发布标识已使用，请核对现有勘误")
        return {"created": False, "correction": prior}

    prior = db.get(CourseCorrection, identifier)
    if prior is not None:
        return existing_response(prior)
    correction = CourseCorrection(
        id=identifier, course_id=course_id, publisher_id=publisher, title=title, body=content,
    )
    db.add(correction)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        prior = db.get(CourseCorrection, identifier)
        if prior is not None:
            return existing_response(prior)
        raise
    db.refresh(correction)
    return {"created": True, "correction": correction}


@router.post("/{correction_id}/withdraw", response_model=CorrectionOut)
def withdraw_course_correction(
    course_id: int, correction_id: UUID, response: Response,
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    query = db.query(CourseCorrection).filter_by(course_id=course_id, id=str(correction_id))
    if query.first() is None:
        raise HTTPException(status_code=404, detail="勘误不存在")
    query.filter(CourseCorrection.withdrawn_at.is_(None)).update(
        {CourseCorrection.withdrawn_at: datetime.utcnow()}, synchronize_session=False,
    )
    db.commit()
    return query.populate_existing().one()
