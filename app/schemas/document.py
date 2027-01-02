"""课程与上传文档数据模型。"""

from datetime import datetime

from pydantic import BaseModel, Field


class CourseCreate(BaseModel):
    """创建课程时的请求数据。"""
    name: str


class CourseOut(BaseModel):
    """课程接口返回的公开字段。"""
    id: int
    name: str
    owner_id: int
    created_at: datetime

    model_config = {"from_attributes": True}


class PdfCoverageOut(BaseModel):
    """PDF 原始页码的索引覆盖，区间为两端包含。"""
    total_pages: int
    indexed_pages: int
    skipped_ranges: list[tuple[int, int]]

    model_config = {"from_attributes": True}


class DocumentOut(BaseModel):
    """前端轮询和资料面板使用的公开文档状态。"""
    id: int
    course_id: int
    filename: str
    file_type: str
    size: int
    status: str
    retry_count: int
    chunk_count: int
    pdf_coverage: PdfCoverageOut | None = None
    error_msg: str | None = None
    created_at: datetime

    model_config = {"from_attributes": True}

class PdfPreviewOut(BaseModel):
    """尚未索引的 PDF 文本覆盖预览。"""
    total_pages: int
    text_pages: int
    skipped_ranges: list[tuple[int, int]]

class RetrievalPreviewIn(BaseModel):
    question: str = Field(min_length=1, max_length=500)
    expected_document_id: int | None = Field(default=None, gt=0)


class RetrievalHitOut(BaseModel):
    document_id: int
    filename: str
    page: int | None
    snippet: str


class RetrievalPreviewOut(BaseModel):
    hits: list[RetrievalHitOut]
    has_indexed_documents: bool
    expected_available: bool | None = None


class StudentEnrollmentIn(BaseModel):
    username: str = Field(min_length=1, max_length=50)

    model_config = {"extra": "forbid"}


class StudentRosterEntry(BaseModel):
    username: str


class StudentEnrollmentOut(StudentRosterEntry):
    added: bool


class IndexedPageChunkOut(BaseModel):
    chunk_index: int
    text: str
    truncated: bool


class IndexedPageOut(BaseModel):
    document_id: int
    filename: str
    page: int
    total_pages: int | None
    coverage: str
    chunks: list[IndexedPageChunkOut]
    limited: bool
