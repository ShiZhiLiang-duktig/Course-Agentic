"""安全的流式上传保存与文件标识计算。"""

import hashlib
from pathlib import Path
from uuid import uuid4

from fastapi import UploadFile

from app.core.config import settings
from app.core.exceptions import AppError

ALLOWED_EXTENSIONS = {".pdf", ".md", ".markdown"}
FILE_TYPE_MAP = {".pdf": "pdf", ".md": "md", ".markdown": "md"}


async def save_upload(file: UploadFile) -> tuple[Path, str, int, str]:
    """将上传文件流式写入磁盘，并返回路径、摘要、大小和逻辑类型。"""
    filename = file.filename or "upload"
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_EXTENSIONS:
        raise AppError("只支持 PDF 和 Markdown 文件", status_code=400)

    dest = settings.upload_path / f"{uuid4().hex}{suffix}"
    max_bytes = settings.max_upload_mb * 1024 * 1024
    md5 = hashlib.md5()
    size = 0

    try:
        # 分块读取，避免大文件整体进入内存；写入时同步计算文件摘要。
        with dest.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > max_bytes:
                    raise AppError(
                        f"文件超过 {settings.max_upload_mb}MB 限制", status_code=413
                    )
                md5.update(chunk)
                out.write(chunk)
    except AppError:
        # 校验失败时不能保留不完整文件。
        dest.unlink(missing_ok=True)
        raise
    except Exception:
        dest.unlink(missing_ok=True)
        raise

    if size == 0:
        dest.unlink(missing_ok=True)
        raise AppError("文件为空", status_code=400)

    return dest, md5.hexdigest(), size, FILE_TYPE_MAP[suffix]
