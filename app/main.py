"""接口应用入口。

本模块负责注册接口、启动回调、静态前端和健康检查，具体业务位于接口层和服务层。
"""

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

import aio_pika
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text

from app.api import auth, chat, course_corrections, course_practice, courses, documents, feedback, retrieval_issues
from app.core.config import settings
from app.core.exceptions import AppError, app_error_handler, unhandled_error_handler
from app.core.logging import setup_logging
from app.db import models  # 导入模型以完成数据库映射注册
from app.db.seed import seed_demo_data
from app.db.session import Base, SessionLocal, engine
from app.services import session_service, vector_store

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"


@asynccontextmanager
async def lifespan(app: FastAPI):
    """在接收请求前初始化日志、数据表和演示数据。"""
    # 启动阶段准备日志、创建缺失表并写入演示账号。
    setup_logging("DEBUG" if settings.debug else "INFO")
    Base.metadata.create_all(bind=engine)
    seed_demo_data()
    yield


app = FastAPI(title=settings.app_name, lifespan=lifespan)
# 当前跨域配置较宽松，生产环境应收紧允许来源。
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_exception_handler(AppError, app_error_handler)
app.add_exception_handler(Exception, unhandled_error_handler)

app.include_router(auth.router)
app.include_router(courses.router)
app.include_router(course_corrections.router)
app.include_router(course_practice.router)
app.include_router(documents.router)
app.include_router(chat.router)
app.include_router(feedback.router)
app.include_router(retrieval_issues.router)

# 浏览器前端由同一个接口进程提供。
if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index():
    """返回单页前端入口。"""
    return FileResponse(STATIC_DIR / "index.html")


async def _check_mysql() -> bool:
    """使用开销最小的查询探测关系型数据库。"""
    db = SessionLocal()
    try:
        db.execute(text("SELECT 1"))
        return True
    except Exception:
        return False
    finally:
        db.close()


async def _check_rabbitmq() -> bool:
    """建立并立即关闭一次短连接，以探测消息队列。"""
    try:
        conn = await asyncio.wait_for(
            aio_pika.connect_robust(settings.rabbitmq_url), timeout=3
        )
        await conn.close()
        return True
    except Exception:
        return False


@app.get("/health")
async def health() -> dict:
    """报告所有必需基础设施是否可访问。"""
    mysql_ok = await _check_mysql()
    redis_ok = await session_service.ping()
    chroma_ok = await asyncio.to_thread(vector_store.heartbeat)
    mq_ok = await _check_rabbitmq()
    services = {
        "mysql": mysql_ok,
        "redis": redis_ok,
        "chroma": chroma_ok,
        "rabbitmq": mq_ok,
    }
    return {
        "status": "ok" if all(services.values()) else "degraded",
        "services": services,
    }
