"""数据库映射模型。

关系型数据库保存用户、课程、文档处理状态、会话元数据、问答记录和反馈，
是业务事实来源。向量数据和短期消息分别保存在其他存储中。

当前教学实现由应用代码维护关联关系，没有建立数据库级外键。
"""

from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.session import Base


def utcnow() -> datetime:
    """为数据库字段提供默认时间。"""
    return datetime.utcnow()


class User(Base):
    """系统账号，用于密码登录和令牌鉴权。"""
    __tablename__ = "sys_user"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    username: Mapped[str] = mapped_column(String(50), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(100))
    role: Mapped[str] = mapped_column(String(20), default="STUDENT")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Course(Base):
    """课程及其所属教师。"""
    __tablename__ = "course"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(100))
    owner_id: Mapped[int] = mapped_column(BigInteger, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class CourseMember(Base):
    """课程成员关系，是课程级数据权限的唯一依据。

    课程归属（`Course.owner_id`）只表示谁是创建者，真正决定「能否查看这门课的
    资料和问答」的是这张表；教师建课时会同步写入一条 OWNER 记录，管理员不落表。
    """
    __tablename__ = "course_member"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, index=True)
    # OWNER 表示课程创建者，TEACHER 表示协同教师，STUDENT 表示选课学生。
    role: Mapped[str] = mapped_column(String(20), default="STUDENT")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)

    # 同一用户在同一门课里只允许一条成员记录，避免重复授权导致权限判断出现歧义。
    __table_args__ = (
        UniqueConstraint("course_id", "user_id", name="uq_course_member"),
    )


class Document(Base):
    """上传的原始文档及异步入库状态。"""
    __tablename__ = "document"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    filename: Mapped[str] = mapped_column(String(255))
    file_type: Mapped[str] = mapped_column(String(20))
    size: Mapped[int] = mapped_column(BigInteger, default=0)
    md5: Mapped[str] = mapped_column(String(32), index=True)
    storage_path: Mapped[str] = mapped_column(String(500))
    # 状态按待处理、处理中、成功或失败流转，接口和后台任务都会更新此字段。
    status: Mapped[str] = mapped_column(String(20), default="PENDING", index=True)
    retry_count: Mapped[int] = mapped_column(Integer, default=0)
    chunk_count: Mapped[int] = mapped_column(Integer, default=0)
    error_msg: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    created_by: Mapped[int] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)

    pdf_coverage_record: Mapped["DocumentPdfCoverage | None"] = relationship(
        cascade="all, delete-orphan",
    )

    __table_args__ = (Index("idx_doc_course_status", "course_id", "status"),)

    @property
    def pdf_coverage(self) -> "DocumentPdfCoverage | None":
        return self.pdf_coverage_record if self.status == "SUCCESS" else None


class DocumentPdfCoverage(Base):
    """可选的 PDF 索引覆盖记录；旧文档不需要迁移或回填。"""
    __tablename__ = "document_pdf_coverage"

    document_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("document.id", ondelete="CASCADE"), primary_key=True,
    )
    total_pages: Mapped[int] = mapped_column(Integer)
    indexed_pages: Mapped[int] = mapped_column(Integer)
    skipped_ranges: Mapped[list[list[int]]] = mapped_column(JSON)


class ChatSession(Base):
    """会话持久化元数据，消息正文由缓存数据库保存。"""
    __tablename__ = "chat_session"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[int] = mapped_column(BigInteger, index=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    title: Mapped[str] = mapped_column(String(100), default="新会话")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)


class QARecord(Base):
    """一次问答的审计记录及引用信息。"""
    __tablename__ = "qa_record"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(String(36), index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, index=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    question: Mapped[str] = mapped_column(Text)
    # 保存智能体最终使用的检索问题，包括重试后的问题。
    rewritten_question: Mapped[str | None] = mapped_column(Text, nullable=True)
    answer: Mapped[str] = mapped_column(Text)
    sources_json: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    cache_hit: Mapped[int] = mapped_column(Integer, default=0)
    latency_ms: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, index=True)


class Feedback(Base):
    """用户对某条问答记录的评价。"""
    __tablename__ = "feedback"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    qa_id: Mapped[int] = mapped_column(BigInteger, index=True)
    user_id: Mapped[int] = mapped_column(BigInteger, index=True)
    rating: Mapped[int] = mapped_column(Integer, default=1)
    comment: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class RetrievalIssueReport(Base):
    """Student opt-in snapshot; never grants a teacher access to the original QA."""
    __tablename__ = "retrieval_issue_report"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    qa_id: Mapped[int] = mapped_column(BigInteger, unique=True)
    reporter_id: Mapped[int] = mapped_column(BigInteger, index=True)
    category: Mapped[str] = mapped_column(String(32))
    description: Mapped[str] = mapped_column(String(500))
    shared_question: Mapped[str | None] = mapped_column(Text, nullable=True)
    shared_source: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="OPEN")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    handled_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    __table_args__ = (Index("idx_retrieval_issue_queue", "course_id", "status", "created_at"),)


class CourseCorrection(Base):
    """Standalone instructor-authored correction; never modifies an answer or its sources."""
    __tablename__ = "course_correction"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    publisher_id: Mapped[int] = mapped_column(BigInteger)
    title: Mapped[str] = mapped_column(String(100))
    body: Mapped[str] = mapped_column(Text)
    published_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    withdrawn_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    __table_args__ = (Index("idx_course_correction_live", "course_id", "withdrawn_at", "published_at", "id"),)


class CoursePractice(Base):
    """Instructor-authored self-practice prompt and reference answer; no student tracking."""
    __tablename__ = "course_practice"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    course_id: Mapped[int] = mapped_column(BigInteger, index=True)
    publisher_id: Mapped[int] = mapped_column(BigInteger)
    title: Mapped[str] = mapped_column(String(100))
    question: Mapped[str] = mapped_column(Text)
    reference_answer: Mapped[str] = mapped_column(Text)
    published_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    withdrawn_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    __table_args__ = (Index("idx_course_practice_live", "course_id", "withdrawn_at", "published_at", "id"),)
