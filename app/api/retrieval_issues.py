"""Explicit student-to-course-owner evidence issue workflow."""
from datetime import datetime
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_teacher
from app.db.models import QARecord, RetrievalIssueReport, User
from app.db.session import get_db
from app.schemas.retrieval_issue import (
    IssueStatus, RetrievalIssueIn, RetrievalIssueOut, RetrievalIssueQueue, RetrievalIssueSubmitOut,
)
from app.services.permission_service import ensure_course_access, require_course_owner

router = APIRouter(prefix="/api/courses/{course_id}/retrieval-issues", tags=["retrieval-issues"])


def own_student_qa(db: Session, user: User, course_id: int, qa_id: str) -> QARecord:
    if user.role != "STUDENT":
        raise HTTPException(status_code=403, detail="仅学生可以提交检索问题")
    ensure_course_access(db, user, course_id)
    if not qa_id.isascii() or not qa_id.isdecimal() or len(qa_id) > 19:
        raise HTTPException(status_code=422, detail="问答标识无效")
    identifier = int(qa_id)
    if str(identifier) != qa_id or not 0 < identifier <= 2**63 - 1:
        raise HTTPException(status_code=422, detail="问答标识无效")
    qa = db.get(QARecord, identifier)
    if qa is None or qa.user_id != user.id or qa.course_id != course_id:
        raise HTTPException(status_code=404, detail="问答记录不存在")
    return qa


def existing_report(db: Session, user_id: int, course_id: int, qa_id: int):
    return db.query(RetrievalIssueReport).filter_by(
        course_id=course_id, reporter_id=user_id, qa_id=qa_id,
    ).first()


@router.get("/mine/{qa_id}", response_model=RetrievalIssueOut | None)
def get_my_issue(
    course_id: int, qa_id: str, response: Response,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    qa = own_student_qa(db, user, course_id, qa_id)
    return existing_report(db, user.id, course_id, qa.id)


@router.post("/mine/{qa_id}", response_model=RetrievalIssueSubmitOut)
def submit_issue(
    course_id: int, qa_id: str, body: RetrievalIssueIn, response: Response,
    db: Session = Depends(get_db), user: User = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    qa = own_student_qa(db, user, course_id, qa_id)
    user_id, record_id = user.id, qa.id
    prior = existing_report(db, user_id, course_id, record_id)
    if prior is not None:
        return {"created": False, "report": prior}

    description = body.description.strip()
    if not description:
        raise HTTPException(status_code=422, detail="请说明检索问题")
    shared_question = qa.question if body.share_question else None
    shared_source = None
    if body.source_number is not None:
        sources = qa.sources_json if isinstance(qa.sources_json, list) else []
        if body.source_number > len(sources):
            raise HTTPException(status_code=422, detail="所选历史来源不存在")
        source = sources[body.source_number - 1]
        source = source if isinstance(source, dict) else {}
        name, page = source.get("filename"), source.get("page")
        # Same display snapshot as personal history. Do not expose raw metadata or document ids.
        shared_source = {
            "number": body.source_number,
            "filename": name if isinstance(name, str) and name.strip() else "未知来源",
            "page": page if type(page) is int and page > 0 else None,
        }

    report = RetrievalIssueReport(
        id=str(uuid4()), course_id=course_id, qa_id=record_id, reporter_id=user_id,
        category=body.category, description=description, shared_question=shared_question,
        shared_source=shared_source, status="OPEN",
    )
    db.add(report)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        prior = existing_report(db, user_id, course_id, record_id)
        if prior is not None:
            return {"created": False, "report": prior}
        raise
    db.refresh(report)
    return {"created": True, "report": report}


@router.get("", response_model=RetrievalIssueQueue)
def list_issues(
    course_id: int, response: Response, status: IssueStatus = "OPEN",
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    response.headers["Cache-Control"] = "no-store"
    require_course_owner(db, user, course_id)
    query = db.query(RetrievalIssueReport).filter_by(course_id=course_id, status=status)
    # Oldest open reports first; handling one exposes the next. Handled list is recent only.
    order = (RetrievalIssueReport.created_at.asc(), RetrievalIssueReport.id.asc()) if status == "OPEN" else (
        RetrievalIssueReport.handled_at.desc(), RetrievalIssueReport.id.asc())
    rows = query.order_by(*order).limit(51).all()
    return {"items": rows[:50], "has_more": len(rows) > 50}


@router.post("/{report_id}/handled", response_model=RetrievalIssueOut)
def handle_issue(
    course_id: int, report_id: UUID, response: Response,
    db: Session = Depends(get_db), user: User = Depends(require_teacher),
):
    response.headers["Cache-Control"] = "no-store"
    require_course_owner(db, user, course_id)
    identifier = str(report_id)
    query = db.query(RetrievalIssueReport).filter_by(course_id=course_id, id=identifier)
    if query.first() is None:
        raise HTTPException(status_code=404, detail="问题报告不存在")
    query.filter(RetrievalIssueReport.status == "OPEN").update(
        {RetrievalIssueReport.status: "HANDLED", RetrievalIssueReport.handled_at: datetime.utcnow()},
        synchronize_session=False)
    db.commit()
    return query.populate_existing().one()
