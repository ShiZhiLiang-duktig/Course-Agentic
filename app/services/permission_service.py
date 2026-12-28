"""课程级访问控制。

接口层只信任令牌里的用户标识，课程范围必须由服务端判定：`Course.owner_id`
表示课程创建者，`course_member` 表表示显式授权的成员。两者都不满足时一律拒绝，
避免「登录即可查任意课程」的越权。
"""

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.db.models import Course, CourseMember, User

# 成员角色常量，与数据库中的 role 字段取值保持一致。
ROLE_OWNER = "OWNER"
ROLE_TEACHER = "TEACHER"
ROLE_STUDENT = "STUDENT"
# 具备课程资源管理能力的角色：可上传、重建索引、删除资料、添加成员。
MANAGE_ROLES = {ROLE_OWNER, ROLE_TEACHER}


def resolve_course_role(
    course_owner_id: int,
    user_id: int,
    user_role: str,
    member_role: str | None = None,
) -> str | None:
    """计算用户在课程中的有效角色。

    这是纯函数，便于在不连数据库的情况下验证权限规则：
    管理员始终可用；课程创建者视为 OWNER；其余以成员表中的角色为准。
    """
    if user_role == "ADMIN":
        return ROLE_OWNER
    if int(course_owner_id) == int(user_id):
        return ROLE_OWNER
    return member_role or None


def get_member_role(db: Session, course_id: int, user_id: int) -> str | None:
    """读取用户在指定课程中的成员角色，没有记录时返回空。"""
    member = (
        db.query(CourseMember)
        .filter(CourseMember.course_id == course_id, CourseMember.user_id == user_id)
        .first()
    )
    return member.role if member else None


def ensure_course_access(db: Session, user: User, course_id: int) -> Course:
    """校验读权限：课程存在且用户是创建者或成员。

    读权限覆盖问答、检索、资料列表和文档状态查询。
    """
    course = db.get(Course, course_id)
    if course is None:
        raise HTTPException(status_code=404, detail="课程不存在")
    role = resolve_course_role(
        course.owner_id,
        user.id,
        user.role,
        get_member_role(db, course_id, user.id),
    )
    if role is None:
        # 不回显课程是否存在，避免被用来探测其他课程。
        raise HTTPException(status_code=403, detail="无权访问该课程")
    return course


def require_course_manager(db: Session, user: User, course_id: int) -> Course:
    """校验写权限：只有课程创建者、协同教师或管理员可以修改课程资源。"""
    course = ensure_course_access(db, user, course_id)
    role = resolve_course_role(
        course.owner_id,
        user.id,
        user.role,
        get_member_role(db, course_id, user.id),
    )
    if role not in MANAGE_ROLES:
        raise HTTPException(status_code=403, detail="需要课程管理权限")
    return course


def ensure_document_access(db: Session, user: User, course_id: int) -> Course:
    """文档状态查询的权限入口，与课程读权限保持一致。"""
    return ensure_course_access(db, user, course_id)


def require_course_owner(db: Session, user: User, course_id: int) -> Course:
    """管理名单和原件写操作仅限创建者、管理员，不授权协同教师。"""
    course = db.get(Course, course_id)
    if course is None:
        raise HTTPException(status_code=404, detail="课程不存在")
    if user.role != "ADMIN" and (user.role != "TEACHER" or course.owner_id != user.id):
        raise HTTPException(status_code=403, detail="需要课程创建者或管理员权限")
    return course
