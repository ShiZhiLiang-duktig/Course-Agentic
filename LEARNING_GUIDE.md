# Course Agent 项目学习指南

这份指南面向“第一次完整阅读这个项目”的开发者。目标不是只把项目跑起来，而是能够回答下面几个问题：

1. 系统由哪些进程和中间件组成？
2. 一次登录、一次资料上传、一次问答分别经过哪些代码？
3. 哪些数据在 MySQL、Redis、Chroma、RabbitMQ 和本地文件中？
4. Agent 规划、工具调用、证据反思、SSE、缓存和异步任务是怎样串起来的？
5. 修改功能时应该从哪些文件入手？
6. 当前实现有哪些边界和生产化风险？

建议先通读本指南，再按“推荐学习顺序”逐个文件阅读和调试。

---

## 1. 项目一句话定位

这是一个面向课程资料的多用户 Agentic RAG 学习系统：

- 教师上传 PDF 或 Markdown 课程资料。
- RabbitMQ Worker 异步解析、切分、向量化并写入 Chroma。
- 学生在浏览器中针对某门课程提问。
- LangGraph 通过 `plan -> execute_tools -> reflect` 完成受控的规划、工具调用和证据校验。
- 证据不足时 Agent 会在有限次数内改写查询并重试，仍不足则明确兜底。
- 回答和 Agent 过程通过 SSE 流式返回，并附带资料来源。
- MySQL 保存用户、课程、文档、会话元数据和问答记录。
- Redis 保存短期多轮对话和热点问题缓存。

技术上，它是一个“FastAPI 单页应用 + 受控 LangGraph Agent + 独立 Worker + 四个后端基础设施”的教学型项目。

> 旧版学习指南中的“一次检索后直接生成”流程已被 Agent 循环替代。当前入口请优先阅读 `app/graph/workflow.py`、`app/graph/nodes.py`、`app/services/agent_tools.py` 和 `app/services/llm_service.py`。

---

## 2. 系统全景

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Browser                                                              │
│ static/index.html + styles.css + app.js                              │
│ 登录 / 课程切换 / 资料上传 / SSE 问答 / 来源展示 / 反馈             │
└───────────────┬──────────────────────────────────────────────────────┘
                │ HTTP / SSE
                ▼
┌──────────────────────────────────────────────────────────────────────┐
│ FastAPI API 进程：app.main:app                                       │
│ /api/auth  /api/courses  /api/documents  /api/chat  /api/feedback    │
└───────┬───────────────┬───────────────────┬──────────────────────────┘
        │               │                   │
        ▼               ▼                   ▼
┌──────────────┐ ┌─────────────┐ ┌─────────────────────────────────────┐
│ MySQL        │ │ Redis       │ │ Chroma Server                       │
│ 业务持久状态 │ │ 会话与缓存  │ │ 课程文档向量                        │
└──────────────┘ └─────────────┘ └─────────────────────────────────────┘
        ▲               ▲                   ▲
        │               │                   │
        │        ┌──────┴───────────────────┴──────────────┐
        │        │ RabbitMQ Worker：app.worker             │
        └────────┤ 解析文件 / Embedding / 写入 Chroma     │
                 └─────────────────────────────────────────┘
                              ▲
                              │ 文档任务
                       RabbitMQ Exchange / Queue / DLQ
```

可以把各组件理解为：

| 组件 | 核心职责 | 丢失后的影响 |
| --- | --- | --- |
| FastAPI | 认证、课程、文档、问答、SSE、静态页面 | 整个业务不可访问 |
| Worker | 异步处理文档入库 | 上传后长期停留在 `PENDING` |
| MySQL | 业务事实和持久记录 | 用户、课程、文档状态、问答记录丢失 |
| Redis | 多轮会话、热点缓存 | 问答仍可进行，但上下文和缓存丢失 |
| RabbitMQ | API 与 Worker 的异步解耦 | 上传无法触发索引任务 |
| Chroma | 文档向量与检索 | RAG 检索失败，通常走兜底回答 |
| 本地文件系统 | 保存原始 PDF / Markdown | 无法重新索引或重新向量化 |

核心原则：

- **MySQL 是业务状态的唯一持久事实源。**
- **Chroma 是从原始资料派生出的检索索引。**
- **Redis 是可以随时丢失的短期状态。**
- **RabbitMQ 负责传递“需要处理哪个 document_id”，不传递文件本身。**

---

## 3. 技术栈

| 技术 | 在本项目中的用途 |
| --- | --- |
| FastAPI | HTTP API、依赖注入、请求校验、SSE 响应 |
| Uvicorn | ASGI 服务器 |
| Pydantic / pydantic-settings | 请求响应模型、`.env` 配置 |
| SQLAlchemy 2.x | MySQL ORM |
| PyMySQL | MySQL 驱动 |
| JWT + bcrypt | 登录令牌与密码哈希 |
| RabbitMQ + aio-pika | 文档异步处理与死信队列 |
| Redis | 会话历史与热点问题缓存 |
| Chroma | 课程文档向量库 |
| LangChain Text Splitters | 文档切分 |
| pypdf | PDF 文本提取 |
| LangChain OpenAI | 兼容 OpenAI 协议的 LLM 与 Embedding 客户端 |
| LangGraph | RAG 节点编排 |
| 原生 HTML / CSS / JavaScript | 无构建步骤的单页前端 |
| pytest / pytest-asyncio | 单元测试 |
| Nginx | 可选反向代理，重点处理 SSE 和大文件上传 |

当前 Docker Compose 中提供的中间件版本：

- MySQL 8.0
- Redis 7
- RabbitMQ 3.13 Management
- Chroma 0.5.23

---

## 4. 目录地图

```text
course-rag/
├── app/
│   ├── main.py                 # FastAPI 应用入口、路由注册、lifespan、/health
│   ├── worker.py               # RabbitMQ 消费者进程入口
│   ├── api/
│   │   ├── auth.py             # 登录
│   │   ├── courses.py          # 课程列表与创建
│   │   ├── documents.py        # 上传、查询、重新索引、删除
│   │   ├── chat.py             # 会话、SSE 问答、问答记录持久化
│   │   ├── feedback.py         # 反馈与单条问答查询
│   │   └── deps.py             # JWT 用户解析、教师权限
│   ├── core/
│   │   ├── config.py           # Pydantic Settings，固定读取项目根目录 .env
│   │   ├── security.py         # bcrypt、JWT 编解码
│   │   ├── exceptions.py       # 自定义错误和 FastAPI 异常处理
│   │   └── logging.py          # 统一日志格式
│   ├── db/
│   │   ├── session.py          # SQLAlchemy engine / SessionLocal / get_db
│   │   ├── models.py           # 六张业务表
│   │   └── seed.py             # 首次启动时创建演示账号和课程
│   ├── graph/
│   │   ├── state.py            # LangGraph 状态定义
│   │   ├── workflow.py         # 图结构和流式事件适配
│   │   ├── nodes.py            # plan/execute_tools/reflect/generate/fallback
│   │   └── prompts.py          # 规划、反思、回答提示词
│   ├── schemas/
│   │   ├── auth.py             # 登录请求与 Token 响应
│   │   ├── chat.py             # 会话、问答、来源模型
│   │   ├── document.py         # 课程和文档响应模型
│   │   └── feedback.py         # 反馈请求模型
│   ├── services/
│   │   ├── embedding_service.py# local / OpenAI-compatible Embedding
│   │   ├── vector_store.py     # Chroma 客户端、增删查、集合重置
│   │   ├── ingest_service.py   # 文件解析、切分、向量化和状态流转
│   │   ├── mq_service.py       # RabbitMQ 发布、消费、重试、死信
│   │   ├── rag_service.py      # 检索、上下文拼装、来源整理
│   │   ├── agent_tools.py      # Agent 工具注册、参数校验与执行
│   │   ├── llm_service.py      # Function Calling 规划与流式回答
│   │   ├── cache_service.py    # Redis 热点问答缓存
│   │   └── session_service.py  # Redis 会话元数据与历史消息
│   └── utils/
│       ├── files.py            # 上传存储、扩展名校验、MD5、大小限制
│       └── sse.py              # SSE 文本格式
├── static/
│   ├── index.html              # 登录页和工作台结构
│   ├── styles.css              # 视觉系统和响应式布局
│   ├── app.js                  # 全部前端状态与 API 交互
│   └── vendor/lucide.min.js    # 本地图标库
├── tests/                      # 少量单元测试
├── eval/                       # 检索 Recall@K 评测
├── data/uploads/               # 运行时上传文件，不应提交
├── chroma_data/                # 本地 Chroma 数据示例，不应提交
├── docker-compose.yml          # 四个中间件
├── nginx.conf                  # 可选反向代理
├── requirements.txt            # 主依赖
├── requirements-embedding.txt  # 本地 Embedding 额外依赖
├── DEPLOY.md                   # 部署说明
└── LEARNING_GUIDE.md           # 本文
```

---

## 5. 启动过程

### 5.1 两个独立进程

项目运行时至少需要两个 Python 进程：

1. API 进程：

```powershell
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000
```

2. Worker 进程：

```powershell
.\.venv\Scripts\python.exe -m app.worker
```

`app/main.py` 只定义 ASGI 应用，不负责启动 Uvicorn。因此直接运行 `python app/main.py` 会完成模块加载后退出。

### 5.2 FastAPI 启动过程

执行 `uvicorn app.main:app` 时，大致发生：

1. Python 导入 `app.main`。
2. `app.main` 导入 `app.core.config.settings`。
3. Pydantic Settings 读取项目根目录 `.env`。
4. `app.db.session` 根据 `DATABASE_URL` 创建 SQLAlchemy Engine。
5. `app.main` 导入全部模型和路由。
6. FastAPI 注册异常处理器、CORS、API 路由和 `/static`。
7. FastAPI 进入 `lifespan`：
   - 配置日志；
   - `Base.metadata.create_all()` 建表；
   - `seed_demo_data()` 创建演示数据；
   - 应用开始接收请求。

重要限制：`create_all()` 只能创建不存在的表，不能修改已有表结构，也不能创建数据库本身。生产项目应使用 Alembic 迁移。

### 5.3 Worker 启动过程

`app.worker.main()` 进入无限循环：

1. 配置日志。
2. `consume(process_document)` 连接 RabbitMQ。
3. 声明死信交换机、死信队列、业务交换机和业务队列。
4. 以 `prefetch_count=2` 消费任务。
5. 收到消息后调用 `process_document(document_id)`。
6. 成功后 `ack`；失败则按重试次数 `nack`。
7. RabbitMQ 断开后等待 5 秒重新连接。

### 5.4 配置文件

配置定义在 `app/core/config.py`，`PROJECT_ROOT` 通过 `Path(__file__).resolve().parents[2]` 得到项目根目录，因此 `.env` 不再依赖当前工作目录。

主要配置分组：

| 分组 | 配置项 |
| --- | --- |
| 应用 | `APP_NAME`, `DEBUG` |
| MySQL | `DATABASE_URL` |
| Redis | `REDIS_URL` |
| RabbitMQ | `RABBITMQ_URL`, `RABBITMQ_EXCHANGE`, `RABBITMQ_QUEUE`, `RABBITMQ_ROUTING_KEY`, `RABBITMQ_DLX`, `RABBITMQ_DLQ` |
| Chroma | `CHROMA_HOST`, `CHROMA_PORT`, `CHROMA_COLLECTION` |
| LLM | `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_TIMEOUT` |
| Embedding | `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY` |
| RAG | `CHUNK_SIZE`, `CHUNK_OVERLAP`, `TOP_K`, `SCORE_THRESHOLD`, `MAX_HISTORY_TURNS` |
| 会话和缓存 | `SESSION_TTL`, `HOT_CACHE_TTL` |
| Agent | `AGENT_MAX_RETRIES`, `AGENT_MAX_TOOL_CALLS`, `AGENT_PLANNER_ENABLED`, `AGENT_PLANNER_TIMEOUT` |
| 上传 | `MAX_UPLOAD_MB`, `UPLOAD_DIR` |
| JWT | `JWT_SECRET`, `JWT_ALGORITHM`, `JWT_EXPIRE_MINUTES` |

注意：

- `.env` 含密钥，不能提交。
- 环境变量优先级高于 `.env`，排查配置时要同时检查系统环境变量。
- `UPLOAD_DIR` 使用相对路径 `data/uploads`，相对的是**进程当前工作目录**，建议始终从项目根目录启动。
- MySQL 数据库本身必须先存在，`create_all()` 不会执行 `CREATE DATABASE`。

### 5.5 PyCharm 运行配置

API：

```text
Run: Module name
Module name: uvicorn
Parameters: app.main:app --host 127.0.0.1 --port 8000 --reload
Working directory: 项目根目录
Python interpreter: 项目 .venv
```

Worker：

```text
Run: Module name
Module name: app.worker
Parameters: 留空
Working directory: 项目根目录
Python interpreter: 项目 .venv
```

调试时建议去掉 Uvicorn 的 `--reload`，否则自动重载子进程可能影响断点。

### 5.6 启动顺序

推荐顺序：

1. 启动 MySQL。
2. 启动 Redis。
3. 启动 RabbitMQ。
4. 启动 Chroma Server。
5. 创建数据库。
6. 启动 FastAPI API。
7. 启动 Worker。
8. 打开 `/health` 确认四项服务为 `true`。
9. 打开 `/` 登录并测试上传与问答。

健康检查：

```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

返回 `degraded` 表示至少一个依赖不可用。

---

## 6. 数据模型

模型位于 `app/db/models.py`。六张表之间没有数据库级外键，关联关系主要由应用代码维护。

### 6.1 `sys_user`

用户表。

- `id`
- `username`：唯一
- `password_hash`：bcrypt 哈希
- `role`：`TEACHER`, `STUDENT`, `ADMIN`
- `created_at`

### 6.2 `course`

课程表。

- `id`
- `name`
- `owner_id`：创建课程的教师 ID
- `created_at`

### 6.3 `document`

课程资料表，也是异步索引任务的状态表。

- `id`
- `course_id`
- `filename`
- `file_type`：`pdf` 或 `md`
- `size`
- `md5`：用于去重
- `storage_path`：本地原始文件路径
- `status`：`PENDING` / `PROCESSING` / `SUCCESS` / `FAILED`
- `retry_count`
- `chunk_count`
- `error_msg`
- `created_by`
- `created_at`
- `updated_at`

复合索引：`course_id + status`。

### 6.4 `chat_session`

聊天会话的持久元数据。

- 会话 UUID
- `user_id`
- `course_id`
- `title`
- `created_at`
- `updated_at`

真正的消息正文不在 MySQL 中，而保存在 Redis。

### 6.5 `qa_record`

每次问答的持久记录。

- 原始问题
- 改写后的问题
- 最终回答
- 来源 JSON
- 是否命中缓存
- 延迟
- 用户、课程、会话 ID

这条记录同时是反馈功能校验 `qa_id` 的依据。

### 6.6 `feedback`

回答反馈。

- `qa_id`
- `user_id`
- `rating`：`-1` 或 `1`
- 可选评论

### 6.7 状态机

文档状态：

```text
上传成功
   │
   ▼
PENDING ──Worker 开始处理──▶ PROCESSING
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
                 SUCCESS                     FAILED
                    │                           │
                    │                     重新索引
                    └──────────────◀────────────┘
```

失败重试时，`retry_count` 会递增。进入第三次失败后，消息进入死信队列，不会再自动重试。

---

## 7. API 地图

### 7.1 认证

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | 公开 | 用户名密码登录，返回 JWT |

### 7.2 课程

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/courses` | 登录用户 | 课程列表 |
| POST | `/api/courses` | 教师/管理员 | 创建课程 |

### 7.3 文档

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/courses/{course_id}/documents` | 教师/管理员 | 上传并发布索引任务 |
| GET | `/api/courses/{course_id}/documents` | 登录用户 | 查询课程资料 |
| GET | `/api/documents/{document_id}` | 登录用户 | 查询单份资料 |
| POST | `/api/documents/{document_id}/reindex` | 教师/管理员 | 重新索引 |
| DELETE | `/api/documents/{document_id}` | 教师/管理员 | 删除文件和向量 |

### 7.4 聊天

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/chat/sessions` | 登录用户 | 显式创建会话 |
| GET | `/api/chat/sessions` | 登录用户 | 最近 50 个会话 |
| GET | `/api/chat/sessions/{session_id}/messages` | 会话所属用户 | 查询 Redis 历史 |
| POST | `/api/chat/stream` | 登录用户 | SSE 流式问答 |

前端当前主要使用 `/api/chat/stream`，未显式调用“创建会话”接口。首次提问时，服务端会自动创建 `ChatSession`。

### 7.5 反馈与其他

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/feedback` | 登录用户 | 对本人问答提交反馈 |
| GET | `/api/qa/{qa_id}` | 记录所属用户 | 查询单条问答详情 |
| GET | `/health` | 公开 | MySQL、Redis、Chroma、RabbitMQ 检查 |
| GET | `/` | 公开 | 返回前端 HTML |

### 7.6 响应格式

当前项目混用了三种响应风格：

- Pydantic 模型直接序列化；
- `HTTPException` 默认 `{"detail": ...}`；
- `AppError` / 反馈接口使用 `{"code": ..., "message": ..., "data": ...}`。

学习时要意识到这一点。生产项目通常应统一错误响应结构。

---

## 8. 认证与权限

### 8.1 登录

代码路径：

```text
POST /api/auth/login
  -> app/api/auth.py::login
  -> app/core/security.py::verify_password
  -> app/core/security.py::create_access_token
```

密码使用 bcrypt 哈希。JWT payload 包含：

```json
{
  "sub": "用户 ID 字符串",
  "role": "TEACHER",
  "exp": "过期时间"
}
```

API 使用 `HTTPBearer` 获取 `Authorization: Bearer <token>`。

### 8.2 当前用户解析

`app/api/deps.py::get_current_user`：

1. 从请求头取 Bearer Token。
2. 解码 JWT。
3. 从 `sub` 取出用户 ID。
4. 再次查询 MySQL 获取最新用户记录。
5. 返回 `User` ORM 对象。

因此即使 Token 中带角色，最终权限判断仍以数据库中的用户记录为准。

### 8.3 教师权限

`require_teacher` 允许：

- `TEACHER`
- `ADMIN`

上传、重新索引、删除资料和创建课程都依赖该依赖项。

### 8.4 前端登录态

`static/app.js` 将 Token 和用户信息放入 `sessionStorage`：

- `yzh_token`
- `yzh_user`

这样刷新当前标签页后仍保持登录，关闭标签页后失效。

### 8.5 当前权限边界

需要特别注意：当前代码并没有真正实现“学生只能看到自己加入的课程”。

- `GET /api/courses` 返回所有课程。
- 文档列表接口只检查是否登录，没有检查课程成员关系。
- 问答接口只检查课程是否存在，没有检查用户是否属于该课程。
- 教师上传时检查了课程归属：非管理员教师只能给 `owner_id` 为自己的课程上传。

因此当前更接近“登录后共享课程空间”，而不是严格的多租户课程系统。若要继续开发，应新增课程成员关系表，并在课程、文档、聊天接口统一校验。

---

## 9. 关键流程一：资料上传与异步入库

这是项目最重要的异步链路。

### 9.1 完整时序

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as FastAPI
    participant F as Local File
    participant M as MySQL
    participant Q as RabbitMQ
    participant W as Worker
    participant E as Embedding
    participant C as Chroma
    participant R as Redis

    B->>A: POST /api/courses/{id}/documents
    A->>A: require_teacher + 课程归属检查
    A->>F: 流式保存文件，计算 MD5 和大小
    A->>M: 查询同课程同 MD5 的非 FAILED 文档
    alt 已存在
        A->>F: 删除新临时文件
        A-->>B: 返回已有文档
    else 新文档
        A->>M: 插入 Document(status=PENDING)
        A->>Q: publish {document_id}
        A-->>B: 202 Accepted
        Q->>W: 消费文档任务
        W->>M: status=PROCESSING
        W->>F: 读取文件
        W->>W: PDF/Markdown 提取 + 文本切分
        W->>E: 批量生成 Embedding
        W->>C: 删除旧向量并写入新向量
        W->>M: status=SUCCESS, chunk_count
        W->>R: 清除该课程热点缓存
        W->>Q: ack
    end
```

### 9.2 上传步骤对应的代码

1. 请求进入 `app/api/documents.py::upload_document`。
2. `require_teacher` 校验角色。
3. 检查课程存在和教师是否拥有课程。
4. `app/utils/files.py::save_upload`：
   - 校验扩展名 `.pdf`, `.md`, `.markdown`；
   - 以 UUID 文件名保存，避免路径穿越和重名；
   - 1 MB 分块读取；
   - 计算 MD5 和文件大小；
   - 超过 `MAX_UPLOAD_MB` 立即删除并返回 413；
   - 空文件返回 400。
5. 查询同课程、同 MD5、非 `FAILED` 的文档。
6. 创建 `Document(status="PENDING")`。
7. `app/services/mq_service.py::publish_document_task` 发布消息。
8. 接口返回 202。

如果 RabbitMQ 发布失败：

- 文档已被插入 MySQL；
- 状态改为 `FAILED`；
- 接口返回 503；
- 原始文件保留，后续可以重新索引。

### 9.3 Worker 处理步骤

`app/services/ingest_service.py::process_document`：

1. 从 MySQL 读取文档。
2. 文档不存在则记录日志并返回。
3. 已经是 `SUCCESS` 则跳过，保证部分幂等。
4. 状态改为 `PROCESSING`。
5. 检查原始文件是否存在。
6. 在后台线程中解析和切分：
   - PDF：逐页调用 `pypdf.PdfReader`；
   - Markdown：读取 UTF-8 文本；
   - 使用 `RecursiveCharacterTextSplitter`；
   - 默认 `chunk_size=500`，`chunk_overlap=100`。
7. 每个片段保留 `text` 和 `page`。
8. 将全部片段交给 `EmbeddingService.aembed_texts`。
9. 删除该文档旧向量。
10. 调用 `vector_store.add_chunks` 分批写入 Chroma。
11. 更新为 `SUCCESS`，写入 `chunk_count`。
12. 清除该课程热点缓存。

Markdown 没有真实页码，因此所有片段都标记为第 1 页。

### 9.4 失败与重试

任一步骤抛异常后：

1. 数据库回滚；
2. 文档状态改为 `FAILED`；
3. `retry_count += 1`；
4. `error_msg` 保存前 900 个字符；
5. 抛出 `IngestError`；
6. RabbitMQ 消费者读取 `IngestError.retry_count`。

处理策略：

- `retry_count < 3`：等待 2 秒，`nack(requeue=True)`；
- `retry_count >= 3`：`nack(requeue=False)`，消息进入死信队列。

RabbitMQ 队列参数：

- 业务交换机：`rag.document.exchange`
- 业务队列：`rag.document.ingest`
- routing key：`document.ingest`
- 死信交换机：`rag.document.dlx`
- 死信队列：`rag.document.dlq`

### 9.5 去重的细节

去重键是 `course_id + md5`，但只排除 `FAILED` 文档。因此：

- 成功索引的同内容文件会复用旧文档；
- `PENDING` 或 `PROCESSING` 的重复文件也会复用；
- 之前失败的同内容文件允许重新上传。

MD5 用于内容去重足够常见，但不应被当作安全哈希使用。

---

## 10. Embedding 与向量存储

### 10.1 Embedding 服务

`app/services/embedding_service.py` 支持两种模式：

#### `EMBEDDING_PROVIDER=local`

- 使用 `sentence-transformers`；
- 默认模型 `BAAI/bge-small-zh-v1.5`；
- 首次调用时懒加载模型；
- 需要安装 `requirements-embedding.txt`；
- 使用 `asyncio.to_thread` 避免阻塞事件循环。

#### `EMBEDDING_PROVIDER=openai`

- 使用 OpenAI Python Client；
- 兼容任何 OpenAI Embeddings API；
- 必须有 `EMBEDDING_API_KEY`；
- 可配置 `EMBEDDING_BASE_URL`；
- 同样在线程中执行同步网络调用。

切换 Embedding 模型时，向量维度通常变化，必须清空旧 Chroma 集合并重新索引全部文档。

### 10.2 Chroma 结构

`app/services/vector_store.py`：

- 使用 `chromadb.HttpClient` 连接 Server 模式；
- 集合名默认 `course_chunks`；
- 距离度量是 cosine；
- 向量 ID：`doc_{document_id}_chunk_{index}`；
- 每批写入 64 条。

每条向量的 metadata：

```json
{
  "course_id": 1,
  "document_id": 15,
  "filename": "course.pdf",
  "chunk_index": 3,
  "page": 12
}
```

查询时使用：

```python
where={"course_id": course_id}
```

因此所有课程共用一个 Chroma collection，但通过 metadata 做课程过滤。

### 10.3 相似度分数

Chroma 返回 cosine distance：

```python
score = 1.0 - distance
```

并限制在 `[0, 1]`。`SCORE_THRESHOLD` 默认是 `0.35`。

注意：不同 Embedding 模型、不同 distance 定义下，这个阈值的含义会变化。调阈值时应使用 `eval/` 中的检索评测，而不是凭感觉修改。

---

## 11. 关键流程二：一次 Agent 问答

### 11.1 完整时序

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as FastAPI
    participant R as Redis
    participant M as MySQL
    participant G as LangGraph Agent
    participant L as LLM
    participant T as Tools
    participant C as Chroma

    B->>A: POST /api/chat/stream
    A->>M: 校验 Course / ChatSession
    A->>R: ensure_session + get_hot
    alt 命中热点缓存
        A-->>B: meta + plan(cache) + token + sources + done
    else 未命中
        A->>R: get_history
        A->>G: astream(Agent State)
        G->>L: Function Calling 规划
        L-->>G: 工具名 + 参数
        G-->>A: SSE plan
        G->>T: 执行受控工具
        T->>C: 课程向量检索
        T-->>G: 片段、分数、元数据
        G-->>A: SSE tool_start/tool_result
        G->>G: 证据充分性校验
        alt 证据不足且可重试
            G->>L: 生成新的检索查询
            G-->>A: SSE reflection
            G->>G: 回到 plan
        else 证据充分
            G->>L: 带证据流式生成
            L-->>G: token
            G-->>A: SSE token/sources
        else 超过重试预算
            G-->>A: SSE reflection + fallback token
        end
        A->>M: 保存 QARecord
        A->>R: 追加消息 + 写热缓存
        A-->>B: done(qa_id, latency, retry_count)
    end
```

### 11.2 `chat_stream` 入口

`app/api/chat.py::chat_stream`：

1. 校验课程存在。
2. 如果传了 `session_id`：
   - 查询 MySQL；
   - 校验会话属于当前用户；
   - 校验会话与课程一致。
3. 如果没传 `session_id`：
   - 生成 UUID；
   - 创建 `ChatSession`；
   - 标题取问题前 20 个字符。
4. 在 Redis 中确保会话元数据存在。
5. 检查热点缓存。
6. 未命中则读取最近历史并返回 `StreamingResponse`。

### 11.3 热点缓存

`app/services/cache_service.py`：

- 问题会先 `strip()`、转小写、压缩空白；
- 使用规范化问题的 SHA-1；
- Redis Key：`qa:hot:{course_id}:{sha1}`；
- 默认 TTL：600 秒；
- 缓存内容是最终答案和来源；
- 命中时把整段答案作为一个 token 事件返回，并不是真正逐 token 生成。

缓存失效时机：

- 文档索引成功；
- 文档删除；
- 新文档改变课程知识库内容后，旧回答不应继续复用。

### 11.4 Redis 会话

`app/services/session_service.py`：

- 元数据 Key：`chat:sess:{session_id}:meta`
  - hash
  - 保存 `user_id`、`course_id`
- 消息 Key：`chat:sess:{session_id}:msgs`
  - list
  - 每项是 `{"role": "user"|"assistant", "content": "..."}`
- 默认会话 TTL：1800 秒；
- 每次追加消息都会刷新消息和元数据 TTL；
- 只保留最近 `MAX_HISTORY_TURNS * 2` 条消息；
- 规划阶段取最近 6 条帮助理解追问；生成阶段也取最近 6 条构造提示词。

### 11.5 LangGraph 图

`app/graph/workflow.py` 的图结构：

```text
START
  |
  v
plan
  |
  v
execute_tools
  |
  v
reflect
  |-- evidence_sufficient=true -------> generate -> END
  |-- should_retry=true --------------> plan
  `-- retry budget exhausted ---------> fallback -> END
```

关键状态字段定义在 `QAState`：

- 请求上下文：`session_id`、`user_id`、`course_id`、`question`、`history`
- 规划状态：`intent`、`goal`、`plan`、`plan_source`、`retry_count`、`next_query`
- 工具状态：`observations`，每项包含工具名、参数、结果、错误和耗时
- 证据状态：`evidence`、`is_relevant`、`evidence_sufficient`、`reflection`
- 输出状态：`answer`、`sources`、`agent_trace`、`error`

### 11.6 每个节点的职责

#### `plan_node`

- 把问题、最近历史、上一轮工具观察和工具 Schema 交给规划器；
- 通过 Function Calling 得到工具名和参数；
- 限制单次最多 `AGENT_MAX_TOOL_CALLS` 个工具；
- 模型不可用或返回空计划时，使用规则计划兜底；
- 发出 `plan` SSE 事件。

#### `execute_tools_node`

- 只执行 `agent_tools.py` 中注册过的工具；
- 使用 Pydantic 校验参数；
- 将搜索结果合并去重，按相似度排序；
- 把每次工具观察写回 State；
- 发出 `tool_start` 和 `tool_result` SSE 事件。

#### `reflect_node`

- 对话类问题检查是否有证据以及最高相似度是否过阈值；
- 资料目录类问题检查工具是否返回课程资料；
- 证据不足且未超过 `AGENT_MAX_RETRIES` 时，生成新的检索查询；
- 超过重试预算后设置 `should_retry=False`；
- 发出 `reflection` SSE 事件。

#### `generate_node`

- 将合并后的编号证据、工具观察、历史和原问题拼成提示词；
- 调用 LLM 流式生成；
- 通过 LangGraph custom stream writer 发出 `token`；
- 结束后发出 `sources`；
- 返回最终答案和按 `(document_id, page)` 去重后的来源。

#### `fallback_node`

- 不调用生成模型；
- 普通问答返回“资料中没有找到足够证据”；
- 资料目录类问题返回“当前课程还没有可用资料”；
- 来源为空。

### 11.7 来源如何生成

`app/services/rag_service.py::build_sources` 以：

```python
(document_id, page)
```

作为去重键，因此同一文档同一页的多个 chunk 只保留一个来源。来源包含：

- document_id
- filename
- page
- score

前端将其显示为来源标签。

### 11.8 SSE 事件协议

后端通过 `app/utils/sse.py` 生成：

```text
event: token
data: {"content": "回答片段"}

```

事件类型：

| 事件 | 数据 | 说明 |
| --- | --- | --- |
| `meta` | `session_id`, `cache_hit` | 会话和缓存状态 |
| `token` | `content` | 文本增量 |
| `sources` | 来源数组 | 引用资料 |
| `error` | `message` | 工作流错误 |
| `done` | `qa_id`, `latency_ms`, `cache_hit` | 完成、记录 ID、耗时 |

前端 `parseSseBlock` 按空行分割事件，读取 `event:` 与 `data:` 行。

### 11.9 问答持久化

生成结束后：

1. 用独立 SQLAlchemy Session 执行 `_persist_qa`。
2. 写入 `QARecord`。
3. 返回新 `qa_id`。
4. 将用户问题和最终回答追加到 Redis。
5. 如果回答和来源都存在且没有错误，写入热点缓存。
6. 发送 `done` 事件。

### 11.10 缓存与历史的关系

缓存命中也仍然：

- 使用已有 `session_id`；
- 写入新的 `QARecord`；
- 追加用户和助手消息到 Redis；
- 返回新的 `qa_id`。

因此缓存命中不会破坏会话连续性。

---

## 12. 前端结构

### 12.1 页面结构

`static/index.html` 分为三部分：

1. 登录视图 `authView`
2. 工作台 `appView`
3. 新建课程弹窗

工作台布局：

```text
左侧课程导航
  ├── 课程列表
  ├── 新建课程（教师）
  └── 用户身份与退出

主区域
  ├── 顶栏：当前课程、索引状态、新对话
  ├── 对话区：空状态、快捷问题、消息流
  └── 输入区：问题输入、发送状态

右侧资料区
  ├── 资料统计
  ├── 上传区（教师）
  └── 文档列表、索引状态、重新索引、删除
```

### 12.2 前端状态

`static/app.js` 的 `state`：

- `token`：JWT
- `user`：当前用户
- `courses`
- `currentCourseId`
- `sessionId`
- `documents`
- `selectedFile`
- `pollingTimer`
- `busy`
- `streamController`

核心函数：

| 函数 | 职责 |
| --- | --- |
| `login` | 登录、保存 Token、加载课程 |
| `logout` | 清空会话存储、重置页面 |
| `loadCourses` | 拉取课程 |
| `selectCourse` | 重置当前会话和资料 |
| `loadDocuments` | 拉取资料，处理 3 秒轮询 |
| `renderDocuments` | 渲染文件、状态和教师操作 |
| `uploadDocument` | 上传文件并刷新资料 |
| `sendQuestion` | 发起 SSE 请求、解析事件、渲染回答 |
| `renderSources` | 渲染引用 |
| `renderFeedback` | 提交有用/需改进反馈 |
| `resetConversation` | 中止旧流并开始新对话 |

### 12.3 资料状态轮询

前端只会在存在 `PENDING` 或 `PROCESSING` 文档时每 3 秒轮询一次资料列表。全部完成后自动停止。

### 12.4 SSE 与中止

前端使用：

- `fetch`；
- `ReadableStream`；
- `TextDecoder`；
- `AbortController`。

切换课程、新建对话或退出登录时，会中止旧的流式请求，避免旧回答写入新页面。

### 12.5 响应式设计

CSS 断点：

- `1180px`：缩窄侧栏和资料区；
- `980px`：课程导航和资料区变为抽屉；
- `760px`：移动端单栏布局；
- `420px`：更小屏幕细节。

图标来自本地 `static/vendor/lucide.min.js`，不依赖 CDN。

---

## 13. 前后端请求实例

以下命令用于理解接口，不要把真实 Token 或密钥写入文档。

### 13.1 登录

```powershell
$login = Invoke-RestMethod `
  -Method Post `
  -Uri http://127.0.0.1:8000/api/auth/login `
  -ContentType 'application/json' `
  -Body '{"username":"teacher","password":"123456"}'

$headers = @{ Authorization = "Bearer $($login.access_token)" }
```

### 13.2 获取课程

```powershell
Invoke-RestMethod `
  -Uri http://127.0.0.1:8000/api/courses `
  -Headers $headers
```

### 13.3 上传资料

PowerShell 直接上传 multipart 较繁琐，可以使用前端，或用：

```powershell
curl.exe -X POST "http://127.0.0.1:8000/api/courses/1/documents" `
  -H "Authorization: Bearer $($login.access_token)" `
  -F "file=@D:\path\to\course.pdf"
```

### 13.4 SSE 问答

```powershell
curl.exe -N -X POST "http://127.0.0.1:8000/api/chat/stream" `
  -H "Authorization: Bearer $($login.access_token)" `
  -H "Content-Type: application/json" `
  -d "{\"course_id\":1,\"question\":\"这门课的核心内容是什么？\"}"
```

`-N` 用于关闭 curl 缓冲，便于观察流式输出。

---

## 14. 日志、健康检查与排错

### 14.1 日志

`app/core/logging.py` 统一格式：

```text
时间 | 级别 | logger 名称 | 消息
```

并对 `httpx`、`chromadb`、`urllib3` 降噪。

日志重点观察：

- `Worker 已启动`
- `文档入库成功 document_id=... chunks=...`
- `文档入库失败 document_id=...`
- `问题改写失败`
- `向量检索失败`
- `发送入库消息失败`

### 14.2 常见问题

#### 页面启动后立即退出

原因：`app/main.py` 不是脚本入口，只定义了 ASGI app。

解决：使用 Uvicorn，或在 PyCharm 中创建 `Module name=uvicorn` 的运行配置。

#### 修改 `.env` 后不生效

检查：

- `.env` 是否位于项目根目录；
- 是否被系统环境变量覆盖；
- `settings` 在进程启动时缓存，修改后是否重启进程；
- 是否连接了错误的数据库或中间件。

#### `Unknown database 'course_rag'`

原因：`create_all()` 只能建表，不能建库。

解决：

```sql
CREATE DATABASE course_rag
CHARACTER SET utf8mb4
COLLATE utf8mb4_unicode_ci;
```

#### 上传后一直是 `PENDING`

检查：

- Worker 是否启动；
- RabbitMQ 是否可用；
- Worker 日志是否有消费错误；
- 管理台队列是否有堆积或死信。

#### 文档一直是 `PROCESSING`

通常是 Worker 在解析、下载模型或生成 Embedding 时阻塞或异常退出。查看 Worker 日志。

#### 文档 `FAILED`

常见原因：

- PDF 是扫描件，没有可提取文字；
- 本地 Embedding 依赖未安装；
- Embedding API Key 无效；
- Chroma 不可用；
- 模型配置或向量维度不匹配。

#### 问答一直失败

检查：

- `LLM_API_KEY`；
- `LLM_BASE_URL`；
- `LLM_MODEL`；
- 网络是否可以访问模型服务；
- Redis 是否可用。

#### SSE 回答一次性出现

检查中间代理是否缓冲：

- Uvicorn 直连通常正常；
- Nginx 必须配置 `proxy_buffering off`；
- 响应头需要 `X-Accel-Buffering: no`。

#### Chroma 报向量维度不一致

更换 Embedding 模型后，旧向量维度与新向量不同。

解决：

- 删除 Chroma collection；
- 或清空 Chroma 持久化数据；
- 重新上传/重新索引全部文档。

#### 401 Unauthorized

检查：

- `Authorization: Bearer <token>`；
- Token 是否过期；
- `JWT_SECRET` 是否在重启后变化；
- 用户是否仍存在。

---

## 15. 测试与评测

### 15.1 当前测试

| 文件 | 覆盖内容 |
| --- | --- |
| `tests/test_chunking.py` | Markdown 切分、非法类型 |
| `tests/test_graph_route.py` | 相关性校验后的分支 |
| `tests/test_sse.py` | SSE 文本格式 |

运行：

```powershell
.\.venv\Scripts\python.exe -m pytest -q
```

当前测试是单元级，不覆盖数据库、RabbitMQ、Redis、Chroma 和 LLM 集成链路。

### 15.2 检索评测

`eval/run_eval.py` 计算 Recall@K：

```powershell
.\.venv\Scripts\python.exe eval\run_eval.py `
  --file eval\questions.example.jsonl `
  --top-k 5
```

评测文件每行格式：

```json
{"question": "问题", "course_id": 1, "expected_document_ids": [1]}
```

Recall@K 只衡量“期望文档是否出现在前 K 个检索结果”，不评价最终回答质量。

### 15.3 推荐补充的测试

1. 登录成功和失败。
2. `get_current_user` 的过期和非法 Token。
3. 教师只能给自己的课程上传。
4. 上传扩展名、大小、空文件校验。
5. 重复 MD5 行为。
6. MQ 发布失败后文档状态。
7. Worker 状态流转和重试次数。
8. Redis 历史裁剪和 TTL。
9. 热缓存命中和失效。
10. SSE 的完整事件顺序。
11. Chroma metadata 过滤。
12. 前端关键函数的行为测试。

---

## 16. 推荐学习顺序

### 第一遍：建立整体地图

阅读：

1. `LEARNING_GUIDE.md`
2. `README.md`
3. `DEPLOY.md`
4. `docker-compose.yml`
5. `app/main.py`
6. `app/worker.py`

目标：

- 知道系统有几个进程；
- 知道每个中间件做什么；
- 能画出总体架构图。

### 第二遍：认证、配置与数据库

阅读顺序：

1. `app/core/config.py`
2. `app/core/security.py`
3. `app/db/session.py`
4. `app/db/models.py`
5. `app/db/seed.py`
6. `app/api/deps.py`
7. `app/api/auth.py`
8. `app/schemas/auth.py`

目标：

- 能解释 `.env` 如何变成 `settings`；
- 能解释密码和 JWT；
- 能画出六张表的关系；
- 能解释一次登录请求。

### 第三遍：上传、RabbitMQ 和 Worker

阅读顺序：

1. `app/api/documents.py`
2. `app/utils/files.py`
3. `app/services/mq_service.py`
4. `app/worker.py`
5. `app/services/ingest_service.py`
6. `app/services/embedding_service.py`
7. `app/services/vector_store.py`

目标：

- 能解释为什么上传接口很快返回；
- 能解释 `PENDING -> PROCESSING -> SUCCESS/FAILED`；
- 能解释重试和死信队列；
- 能解释文件、MySQL、Chroma 三者如何同步。

### 第四遍：RAG 与 LangGraph

阅读顺序：

1. `app/services/rag_service.py`
2. `app/services/llm_service.py`
3. `app/graph/state.py`
4. `app/graph/nodes.py`
5. `app/graph/prompts.py`
6. `app/graph/workflow.py`

目标：

- 能解释改写、检索、校验、生成、兜底；
- 能解释 `top_k` 和 `score_threshold`；
- 能解释为什么回答会引用资料；
- 能解释检索失败和 LLM 失败时分别发生什么。

### 第五遍：聊天 API、Redis 和 SSE

阅读顺序：

1. `app/services/session_service.py`
2. `app/services/cache_service.py`
3. `app/api/chat.py`
4. `app/utils/sse.py`
5. `static/app.js`

目标：

- 能解释 `ChatSession` 与 Redis 会话的区别；
- 能解释热点缓存；
- 能解释 `meta/token/sources/done`；
- 能解释前后端如何中断流式请求。

### 第六遍：测试、评测和部署

阅读：

1. `tests/`
2. `eval/run_eval.py`
3. `nginx.conf`
4. `docker-compose.yml`
5. `.env.example`

目标：

- 能独立启动系统；
- 能定位常见故障；
- 能修改检索参数并做评测；
- 能解释 Nginx 对 SSE 的要求。

---

## 17. 按目标查找修改位置

| 想做的事情 | 主要文件 |
| --- | --- |
| 修改数据库连接 | `.env`, `app/core/config.py`, `app/db/session.py` |
| 新增数据表 | `app/db/models.py`，并引入迁移工具 |
| 新增登录规则 | `app/core/security.py`, `app/api/auth.py`, `app/api/deps.py` |
| 新增 API | `app/api/*.py`, `app/schemas/*.py`, `app/main.py` |
| 修改上传限制 | `app/core/config.py`, `app/utils/files.py`, `nginx.conf` |
| 修改切分方式 | `app/services/ingest_service.py` |
| 修改 Embedding | `.env`, `app/services/embedding_service.py` |
| 修改向量库 | `app/services/vector_store.py` |
| 修改 RAG 节点 | `app/graph/state.py`, `nodes.py`, `workflow.py` |
| 修改提示词 | `app/graph/prompts.py` |
| 修改聊天事件 | `app/api/chat.py`, `app/utils/sse.py`, `static/app.js` |
| 修改 Redis 历史 | `app/services/session_service.py` |
| 修改缓存策略 | `app/services/cache_service.py` |
| 修改页面布局 | `static/index.html`, `static/styles.css` |
| 修改前端交互 | `static/app.js` |
| 修改消息重试 | `app/services/mq_service.py` |
| 修改文档状态流转 | `app/services/ingest_service.py`, `app/api/documents.py` |

---

## 18. 动手练习

### 练习 1：手工追踪一次问答

准备一个已 `SUCCESS` 的文档，提交问题，然后写出：

1. 请求经过的 API；
2. 是否命中缓存；
3. 改写后的问题；
4. 检索到的文档和片段；
5. 最终 `qa_id`；
6. Redis 中的会话键；
7. MySQL 中的 `qa_record`。

### 练习 2：追踪一次上传

上传一个 Markdown 文件，观察：

- `Document.id`
- RabbitMQ 消息内容
- Worker 日志
- `chunk_count`
- Chroma metadata

### 练习 3：修改切分参数

把 `CHUNK_SIZE` 改为 300，`CHUNK_OVERLAP` 改为 50：

1. 重启 API 和 Worker；
2. 重新索引同一文档；
3. 比较 chunk 数量；
4. 观察回答和来源变化。

### 练习 4：调整相关性阈值

修改 `SCORE_THRESHOLD`，观察：

- 哪些问题从生成变成兜底；
- 哪些原本兜底的问题开始生成；
- 对幻觉风险的影响。

### 练习 5：增加一个 API

例如增加：

```text
GET /api/courses/{course_id}/documents/summary
```

返回：

- 文档总数；
- 成功数；
- 失败数；
- 总 chunk 数。

需要修改：

1. `app/schemas/document.py`
2. `app/api/documents.py`
3. 可选：前端资料统计区
4. 测试

### 练习 6：补一个测试

为 `cache_service._normalize` 增加测试：

- 前后空白被去掉；
- 大写转小写；
- 多个空格压缩；
- 不同表达得到不同 key。

### 练习 7：实现课程成员制度

这是理解权限模型的最佳练习：

1. 新增 `course_member` 表；
2. 增加学生加入/教师邀请接口；
3. 修改 `list_courses`；
4. 修改文档列表和问答接口；
5. 增加越权测试。

---

## 19. 当前实现的生产化风险

这一节很重要。能跑通不等于可以直接对外生产部署。

### 19.1 课程隔离不完整

当前接口基本是“登录后共享所有课程”，没有成员关系表。多用户场景下应优先补齐。

### 19.2 没有数据库迁移

`Base.metadata.create_all()` 不会修改已有表。应引入 Alembic，并禁止依赖启动时自动改结构。

### 19.3 默认密钥风险

`JWT_SECRET` 默认值仅适合本地演示，生产必须使用长随机值。

### 19.4 CORS 配置过宽

当前 `allow_origins=["*"]` 且 `allow_credentials=True`。生产环境应明确允许来源。

### 19.5 跨系统一致性

上传链路跨越 MySQL、文件系统、RabbitMQ、Chroma，没有分布式事务或 Outbox。可能失败在中间状态，需要补偿、对账或状态修复任务。

### 19.6 删除不是完全事务化

删除流程先尝试删 Chroma，再删文件，最后删 MySQL。中间失败可能留下孤立数据。

### 19.7 没有 OCR

扫描版 PDF 没有文字层时会解析为空，最终失败。

### 19.8 没有分页

课程、文档和问答列表没有分页，课程和资料规模增大后会出现性能问题。

### 19.9 没有严格的文件类型检查

目前主要依赖扩展名，未验证 MIME 和真实文件结构。

### 19.10 检索和提示词有边界

- `top_k` 固定；
- 没有 rerank；
- 没有 token 预算计算；
- 来源来自检索结果，不代表已逐句验证；
- 相关资料少时仍可能不够准确。

### 19.11 可观测性不足

目前主要是 stdout 日志，没有：

- request id；
- trace；
- metrics；
- 队列深度监控；
- Embedding / LLM 调用耗时指标；
- 失败告警。

### 19.12 测试不足

核心业务链路缺少集成测试，特别是 RabbitMQ 重试、Redis 缓存、SSE 和权限边界。

---

## 20. 关键概念速查

| 概念 | 本项目中的含义 |
| --- | --- |
| RAG | 先检索课程资料，再让 LLM 基于资料回答 |
| Chunk | 文档切分后的文本片段 |
| Embedding | 文本转向量，用于语义检索 |
| Top K | 检索返回的候选片段数量 |
| Score Threshold | 判断检索结果是否足够相关的最低分 |
| 问题改写 | 把依赖上下文的追问改写为独立问题 |
| SSE | Server-Sent Events，服务器单向持续推送文本事件 |
| 热缓存 | Redis 中按课程和规范化问题缓存完整回答 |
| 死信队列 | 多次失败后存放不再自动重试的消息 |
| lifespan | FastAPI 启动和关闭时执行的上下文 |
| 幂等 | 重复处理同一任务时避免重复副作用 |
| 会话元数据 | MySQL 中的 `ChatSession` 与 Redis 中的 meta hash |

---

## 21. 自测清单

学完后尝试不看代码回答：

1. 为什么上传接口返回 202，而不是等待索引完成？
2. 为什么需要 RabbitMQ 和 Worker？
3. 文件、MySQL、Chroma 分别保存什么？
4. 为什么文档状态需要 `PROCESSING`？
5. 重试三次后消息去了哪里？
6. 为什么 Markdown 的页码都是 1？
7. Embedding 模型切换后为什么要重建索引？
8. `score = 1 - distance` 在什么距离度量下成立？
9. 为什么有 MySQL 会话表还需要 Redis 会话？
10. 热点缓存命中和正常生成的 SSE 有什么区别？
11. 问题改写在什么时候执行？
12. 检索失败时会怎样？
13. LLM 生成失败时会怎样？
14. 为什么来源要按 `(document_id, page)` 去重？
15. 前端如何中断旧问答？
16. Nginx 为什么必须关闭缓冲？
17. 当前权限模型有哪些漏洞？
18. 如果新增一个 RAG 节点，要修改哪些文件？
19. 如果新增一张表，为什么不能只改 `models.py`？
20. 如何用 Recall@K 评测检索质量？

能够完整回答这些问题，基本就掌握了项目的核心。

---

## 22. 最小心智模型

最后用五句话总结整个项目：

1. **浏览器只负责采集问题、展示 Agent 过程和解析 SSE，不负责规划逻辑。**
2. **FastAPI 负责认证、业务 API、会话管理和流式响应。**
3. **上传资料后，RabbitMQ 将耗时的解析和向量化交给独立 Worker。**
4. **LangGraph 将工具规划、证据检索、充分性反思和有限重试串成一条可解释链路。**
5. **MySQL 保存业务事实，Redis 保存短期上下文，Chroma 保存可重建的派生索引。**

只要始终围绕这五句话阅读代码，就不会在文件数量中迷失。
