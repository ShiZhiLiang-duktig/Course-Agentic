"""应用配置。

所有外部依赖和智能体限制集中在这里，避免业务代码中散落连接串和调优参数。
"""

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

PROJECT_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    """运行时配置。

    字段名不区分大小写，并映射到环境变量。默认值用于本地开发，
    部署环境应通过项目根目录的配置文件覆盖。
    """

    app_name: str = "课程学习 Agent"
    debug: bool = True

    # 关系型数据库
    database_url: str = "mysql+pymysql://rag:rag123@127.0.0.1:3306/course_rag?charset=utf8mb4"

    # 缓存数据库
    redis_url: str = "redis://127.0.0.1:6379/0"

    # 消息队列
    rabbitmq_url: str = "amqp://rag:rag123@127.0.0.1:5672/"
    rabbitmq_exchange: str = "rag.document.exchange"
    rabbitmq_queue: str = "rag.document.ingest"
    rabbitmq_routing_key: str = "document.ingest"
    rabbitmq_dlx: str = "rag.document.dlx"
    rabbitmq_dlq: str = "rag.document.dlq"

    # 向量数据库
    chroma_host: str = "127.0.0.1"
    chroma_port: int = 8001
    chroma_collection: str = "course_chunks"

    # 对话模型：兼容通用接口协议
    llm_base_url: str = "https://api.deepseek.com"
    llm_model: str = "deepseek-chat"
    llm_api_key: str = ""
    llm_timeout: int = 60

    # 向量化：本地模型或远程接口
    embedding_provider: str = "local"
    embedding_model: str = "BAAI/bge-small-zh-v1.5"
    embedding_base_url: str = ""
    embedding_api_key: str = ""
    # 单次请求的最大文本条数，部分服务商限制不超过二十条，默认留出余量
    embedding_batch_size: int = 10

    # 检索增强参数
    chunk_size: int = 500
    chunk_overlap: int = 100
    top_k: int = 5
    score_threshold: float = 0.35
    max_history_turns: int = 10
    session_ttl: int = 1800
    hot_cache_ttl: int = 600

    # 智能体硬限制，防止规划错误造成长循环或过量工具调用
    # agent_max_retries 同时作为多跳检索的跳数预算：证据不足时最多再检索几跳。
    agent_max_retries: int = 2
    agent_max_tool_calls: int = 3
    # 复杂问题最多拆成几个子问题；拆解结果会变成并行的检索子查询。
    agent_max_sub_questions: int = 3
    agent_planner_enabled: bool = True
    agent_planner_timeout: int = 30

    # 文件上传
    max_upload_mb: int = 50
    upload_dir: str = "data/uploads"

    # 演示环境：启动时把演示学生账号加入已有课程，避免没有选课数据时看不到任何课程。
    # 生产环境应关闭，改为由教师通过成员接口显式添加。
    seed_demo_membership: bool = True

    # 登录令牌
    jwt_secret: str = "please-change-this-secret"
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 120

    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    @property
    def upload_path(self) -> Path:
        """返回上传目录，并在首次使用时自动创建。"""
        path = Path(self.upload_dir)
        path.mkdir(parents=True, exist_ok=True)
        return path


@lru_cache
def get_settings() -> Settings:
    """构建配置对象并在进程内复用。"""
    return Settings()


settings = get_settings()
