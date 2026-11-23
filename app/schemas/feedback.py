"""用户反馈请求模型。"""

from pydantic import BaseModel, Field


class FeedbackIn(BaseModel):
    """已完成问答的评价和可选评论。"""
    qa_id: int
    rating: int = Field(ge=-1, le=1)
    comment: str | None = Field(default=None, max_length=500)
