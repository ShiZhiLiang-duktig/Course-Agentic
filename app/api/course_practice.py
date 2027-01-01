"""Course-scoped practice publication, browsing and withdrawal."""
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_teacher
from app.db.models import CoursePractice, User
from app.db.session import get_db
from app.schemas.course_practice import PracticeOut, PracticePage, PracticePublishIn, PracticePublishOut
from app.services.permission_service import ensure_course_access, require_course_owner

router = APIRouter(prefix="/api/courses/{course_id}/practice", tags=["course-practice"])
PAGE_SIZE = 20


@router.get("", response_model=PracticePage)
def list_course_practice(
    course_id: int, response: Response, before_id: UUID | None = None,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    ensure_course_access(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    query = db.query(CoursePractice).filter(
        CoursePractice.course_id == course_id, CoursePractice.withdrawn_at.is_(None),
    )
    if before_id is not None:
        # Withdrawn pages remain valid cursors; a foreign-course identifier never scopes this query.
        cursor = db.query(CoursePractice).filter_by(course_id=course_id, id=str(before_id)).first()
        if cursor is None:
            raise HTTPException(status_code=422, detail="分页位置无效，请刷新")
        query = query.filter(or_(
            CoursePractice.published_at < cursor.published_at,
            and_(CoursePractice.published_at == cursor.published_at, CoursePractice.id < cursor.id),
        ))
    rows = query.order_by(CoursePractice.published_at.desc(), CoursePractice.id.desc()).limit(PAGE_SIZE + 1).all()
    return {
        "items": rows[:PAGE_SIZE],
        "next_before_id": rows[PAGE_SIZE - 1].id if len(rows) > PAGE_SIZE else None,
    }


@router.get("/{practice_id}", response_model=PracticeOut)
def read_course_practice(
    course_id: int, practice_id: UUID, response: Response,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    ensure_course_access(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    practice = db.query(CoursePractice).filter(
        CoursePractice.course_id == course_id,
        CoursePractice.id == str(practice_id),
        CoursePractice.withdrawn_at.is_(None),
    ).first()
    if practice is None:
        # Foreign, unknown and withdrawn IDs are indistinguishable to course members.
        raise HTTPException(
            status_code=404, detail={"code": "practice_unavailable"},
            headers={"Cache-Control": "no-store"},
        )
    return practice


@router.post("", response_model=PracticePublishOut)
def publish_course_practice(
    course_id: int, body: PracticePublishIn, response: Response,
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    title, question, reference = body.title.strip(), body.question.strip(), body.reference_answer.strip()
    if not title or not question or not reference:
        raise HTTPException(status_code=422, detail="标题、问题和参考答案不能为空")
    identifier, publisher = str(body.request_id), user.id

    def existing_response(prior):
        if (prior.course_id != course_id or prior.publisher_id != publisher or
                prior.title != title or prior.question != question or prior.reference_answer != reference):
            raise HTTPException(status_code=409, detail="发布标识已使用，请核对现有练习")
        return {"created": False, "practice": prior}

    prior = db.get(CoursePractice, identifier)
    if prior is not None:
        return existing_response(prior)
    practice = CoursePractice(
        id=identifier, course_id=course_id, publisher_id=publisher, title=title, question=question, reference_answer=reference,
    )
    db.add(practice)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        prior = db.get(CoursePractice, identifier)
        if prior is not None:
            return existing_response(prior)
        raise
    db.refresh(practice)
    return {"created": True, "practice": practice}


@router.post("/{practice_id}/withdraw", response_model=PracticeOut)
def withdraw_course_practice(
    course_id: int, practice_id: UUID, response: Response,
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    query = db.query(CoursePractice).filter_by(course_id=course_id, id=str(practice_id))
    if query.first() is None:
        raise HTTPException(status_code=404, detail="练习不存在")
    query.filter(CoursePractice.withdrawn_at.is_(None)).update(
        {CoursePractice.withdrawn_at: datetime.utcnow()}, synchronize_session=False,
    )
    db.commit()
    return query.populate_existing().one()
