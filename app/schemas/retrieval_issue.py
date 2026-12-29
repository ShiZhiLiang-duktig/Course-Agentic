"""Separate opt-in issue reports from private Q&A and ordinary feedback."""
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

IssueCategory = Literal["MISSING_SOURCE", "WRONG_CITATION", "INSUFFICIENT_EVIDENCE", "OTHER"]
IssueStatus = Literal["OPEN", "HANDLED"]


class RetrievalIssueIn(BaseModel):
    model_config = {"extra": "forbid"}
    category: IssueCategory
    description: str = Field(min_length=1, max_length=500)
    share_question: bool = Field(default=False, strict=True)
    source_number: int | None = Field(default=None, strict=True, ge=1)
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def explicit_confirmation(cls, value):
        if value is not True:
            raise ValueError("必须明确确认发送内容")
        return value


class SharedIssueSource(BaseModel):
    number: int
    filename: str
    page: int | None = None


class RetrievalIssueOut(BaseModel):
    model_config = {"from_attributes": True}
    id: str
    category: IssueCategory
    description: str
    shared_question: str | None
    shared_source: SharedIssueSource | None
    status: IssueStatus
    created_at: datetime
    handled_at: datetime | None


class RetrievalIssueSubmitOut(BaseModel):
    created: bool
    report: RetrievalIssueOut


class RetrievalIssueQueue(BaseModel):
    items: list[RetrievalIssueOut]
    has_more: bool
