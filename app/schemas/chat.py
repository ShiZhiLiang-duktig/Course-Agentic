"""会话、问题和引用数据模型。"""

from datetime import datetime

from pydantic import BaseModel, Field


class SessionCreate(BaseModel):
    """显式创建会话时的请求数据。"""
    course_id: int
    title: str | None = None


class SessionOut(BaseModel):
    """返回给前端的会话元数据。"""
    id: str
    course_id: int
    title: str
    created_at: datetime

    model_config = {"from_attributes": True}


class ChatRequest(BaseModel):
    """绑定课程并可关联现有会话的提问请求。"""
    course_id: int
    question: str = Field(min_length=1, max_length=1000)
    session_id: str | None = None


class SourceItem(BaseModel):
    """答案生成后返回的引用元数据。"""
    document_id: int | None = None
    filename: str | None = None
    page: int | None = None
    score: float = 0.0

class QAHistorySearch(BaseModel):
    """本人历史问答搜索；使用请求正文，避免把问题关键词放入 URL。"""
    model_config = {"extra": "forbid"}

    query: str = Field(default="", max_length=200)
    before_id: str | None = Field(default=None, pattern=r"^[1-9][0-9]{0,18}$")


class QAHistorySource(BaseModel):
    """历史引用的原始编号顺序；不承诺文档仍然可用。"""
    filename: str
    page: int | None = None


class QAHistoryItem(BaseModel):
    id: str
    question: str
    answer: str
    sources: list[QAHistorySource]
    created_at: datetime


class QAHistoryPage(BaseModel):
    items: list[QAHistoryItem]
    next_before_id: str | None = None
