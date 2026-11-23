"""课程查询与创建接口。"""

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_teacher
from app.db.models import Course, User
from app.db.session import get_db
from app.schemas.document import CourseCreate, CourseOut

router = APIRouter(prefix="/api/courses", tags=["courses"])


@router.get("", response_model=list[CourseOut])
def list_courses(
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[Course]:
    """返回当前可见课程。

    当前实现向已登录用户开放全部课程，成员权限是后续扩展点。
    """
    return db.query(Course).order_by(Course.id.asc()).all()


@router.post("", response_model=CourseOut)
def create_course(
    body: CourseCreate,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> Course:
    """由当前教师或管理员创建课程。"""
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="课程名不能为空")
    course = Course(name=name[:100], owner_id=user.id)
    db.add(course)
    db.commit()
    db.refresh(course)
    return course
