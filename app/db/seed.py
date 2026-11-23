"""首次启动演示数据。

初始化逻辑具有幂等性：账号只在用户表为空时创建；课程成员关系每次启动都会补齐，
这样即使数据库是旧版本（还没有 course_member 表数据），权限校验也能正常通过。
"""

import logging

from app.core.config import settings
from app.core.security import hash_password
from app.db.models import Course, CourseMember, User
from app.db.session import SessionLocal
from app.services.permission_service import ROLE_OWNER, ROLE_STUDENT

logger = logging.getLogger(__name__)


def seed_demo_data() -> None:
    """创建演示账号和示例课程，并补齐课程成员关系。"""
    db = SessionLocal()
    try:
        if db.query(User).count() == 0:
            teacher = User(username="teacher", password_hash=hash_password("123456"), role="TEACHER")
            student = User(username="student", password_hash=hash_password("123456"), role="STUDENT")
            db.add_all([teacher, student])
            # 刷新会话但不提交事务，使课程记录能取得教师标识。
            db.flush()
            db.add(Course(name="示例课程", owner_id=teacher.id))
            db.commit()
            logger.info("已创建演示账号：teacher/123456、student/123456")
        _backfill_members(db)
    finally:
        db.close()


def _backfill_members(db) -> None:
    """补齐课程成员记录。

    1. 每门课程的创建者必须有一条 OWNER 记录，保证权限判断不依赖硬编码分支。
    2. 演示环境把演示学生加入所有课程，否则刚部署时学生账号看不到任何课程。
    """
    courses = db.query(Course).all()
    if not courses:
        return

    existing = {(int(row.course_id), int(row.user_id)) for row in db.query(CourseMember).all()}
    created = 0

    for course in courses:
        owner_key = (int(course.id), int(course.owner_id))
        if owner_key not in existing:
            db.add(CourseMember(course_id=course.id, user_id=course.owner_id, role=ROLE_OWNER))
            existing.add(owner_key)
            created += 1

    if settings.seed_demo_membership:
        student = db.query(User).filter(User.username == "student").first()
        if student is not None:
            for course in courses:
                student_key = (int(course.id), int(student.id))
                if student_key in existing:
                    continue
                db.add(CourseMember(course_id=course.id, user_id=student.id, role=ROLE_STUDENT))
                existing.add(student_key)
                created += 1

    if created:
        db.commit()
        logger.info("已补齐 %s 条课程成员记录", created)
