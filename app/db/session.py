"""数据库引擎与请求级会话工厂。"""

from typing import Generator

from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import settings


class Base(DeclarativeBase):
    """所有数据库映射模型共用的声明基类。"""
    pass


engine = create_engine(
    settings.database_url,
    # 使用连接前先探活，避免数据库重启后继续使用失效连接。
    pool_pre_ping=True,
    pool_recycle=3600,
    echo=False,
)

SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)


def get_db() -> Generator[Session, None, None]:
    """接口请求结束后自动关闭数据库会话。"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
