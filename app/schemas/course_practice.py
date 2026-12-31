"""Explicit publication and read-only course self-practice prompts and references."""
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator


class PracticePublishIn(BaseModel):
    model_config = {"extra": "forbid"}
    request_id: UUID
    title: str = Field(min_length=1, max_length=100, strict=True)
    question: str = Field(min_length=1, max_length=1000, strict=True)
    reference_answer: str = Field(min_length=1, max_length=2000, strict=True)
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def explicit_confirmation(cls, value):
        if value is not True:
            raise ValueError("必须明确确认发布内容")
        return value


class PracticeOut(BaseModel):
    model_config = {"from_attributes": True}
    id: str
    title: str
    question: str
    reference_answer: str
    published_at: datetime
    withdrawn_at: datetime | None

    @field_validator("published_at", "withdrawn_at")
    @classmethod
    def timezone_utc(cls, value):
        if value is not None and value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value


class PracticePublishOut(BaseModel):
    created: bool
    practice: PracticeOut


class PracticePage(BaseModel):
    items: list[PracticeOut]
    next_before_id: str | None
