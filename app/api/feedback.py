"""问答详情与用户反馈接口。"""

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import Feedback, QARecord, User
from app.db.session import get_db
from app.schemas.feedback import FeedbackIn

router = APIRouter(prefix="/api", tags=["feedback"])


@router.post("/feedback")
def create_feedback(
    body: FeedbackIn,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """为当前用户自己的问答记录添加评价和评论。"""
    qa = db.get(QARecord, body.qa_id)
    if qa is None:
        raise HTTPException(status_code=404, detail="问答记录不存在")
    if qa.user_id != user.id:
        raise HTTPException(status_code=403, detail="不能评价他人的问答")
    item = Feedback(
        qa_id=body.qa_id,
        user_id=user.id,
        rating=body.rating,
        comment=body.comment,
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return {"code": 0, "message": "感谢反馈", "data": {"id": item.id}}


@router.get("/qa/{qa_id}")
def get_qa(
    qa_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """返回当前用户的一条问答记录及引用信息。"""
    qa = db.get(QARecord, qa_id)
    if qa is None or qa.user_id != user.id:
        raise HTTPException(status_code=404, detail="问答记录不存在")
    return {
        "code": 0,
        "message": "ok",
        "data": {
            "id": qa.id,
            "question": qa.question,
            "rewritten_question": qa.rewritten_question,
            "answer": qa.answer,
            "sources": qa.sources_json or [],
            "cache_hit": bool(qa.cache_hit),
            "latency_ms": qa.latency_ms,
            "created_at": qa.created_at.isoformat(),
        },
    }
