"""课程查询与创建接口。"""

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_teacher
from app.db.models import Course, CourseMember, User
from app.db.session import get_db
from app.schemas.document import CourseCreate, CourseOut, StudentEnrollmentIn, StudentEnrollmentOut, StudentRosterEntry
from app.services.permission_service import ROLE_STUDENT, require_course_owner

router = APIRouter(prefix="/api/courses", tags=["courses"])


@router.get("", response_model=list[CourseOut])
def list_courses(
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[Course]:
    """仅显示自己创建或已经加入的课程；管理员可以查看全部课程。"""
    response.headers["Cache-Control"] = "no-store"
    query = db.query(Course)
    if user.role != "ADMIN":
        member_courses = db.query(CourseMember.course_id).filter(
            CourseMember.user_id == user.id, CourseMember.role != "",
        )
        query = query.filter(or_(Course.owner_id == user.id, Course.id.in_(member_courses)))
    return query.order_by(Course.id.asc()).all()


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


@router.get("/{course_id}/students", response_model=list[StudentRosterEntry])
def list_students(
    course_id: int,
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> list[dict]:
    """课程所有者或管理员只查看本课程已加入的学生用户名。"""
    require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    return [
        {"username": username}
        for (username,) in db.query(User.username)
        .join(CourseMember, CourseMember.user_id == User.id)
        .filter(CourseMember.course_id == course_id, CourseMember.role == ROLE_STUDENT,
                User.role == ROLE_STUDENT)
        .order_by(User.username.asc()).all()
    ]


@router.post("/{course_id}/students", response_model=StudentEnrollmentOut)
def add_student(
    course_id: int,
    body: StudentEnrollmentIn,
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(require_teacher),
) -> dict:
    """按精确用户名邀请已有学生；重复提交为幂等操作，不修改已有角色。"""
    course = require_course_owner(db, user, course_id)
    response.headers["Cache-Control"] = "no-store"
    student = db.query(User).filter(User.username == body.username).first()
    # 某些 MySQL 排序规则忽略大小写、重音或结尾空格；再检查原字符串。
    if student is None or student.username != body.username or student.role != ROLE_STUDENT:
        raise HTTPException(status_code=400, detail="未找到该完整用户名对应的学生账号")
    if student.id == course.owner_id:
        raise HTTPException(status_code=409, detail="该账号已是课程创建者，未修改权限")
    student_id, username = student.id, student.username

    def existing_member():
        return db.query(CourseMember).filter(
            CourseMember.course_id == course_id, CourseMember.user_id == student_id,
        ).first()

    def already_added(member):
        if member.role != ROLE_STUDENT:
            raise HTTPException(status_code=409, detail="该账号已有其他课程角色，未修改权限")
        return {"username": username, "added": False}

    existing = existing_member()
    if existing is not None:
        return already_added(existing)

    db.add(CourseMember(course_id=course_id, user_id=student_id, role=ROLE_STUDENT))
    try:
        db.commit()
    except IntegrityError:
        # 并发提交可能同时查到空记录；唯一约束确保不会重复授权。
        db.rollback()
        existing = existing_member()
        if existing is not None:
            return already_added(existing)
        raise
    return {"username": username, "added": True}
