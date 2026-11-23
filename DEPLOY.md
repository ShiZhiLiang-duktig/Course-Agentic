# 部署清单与步骤（你自己部署）

这个项目需要 4 个中间件 + 1 个后端应用 + 1 个 Worker。Nginx 可选。

## 一、需要部署的东西

| 组件 | 版本 | 默认端口 | 用途 | 是否必须 |
| --- | --- | --- | --- | --- |
| MySQL | 8.0 | 3306 | 用户、课程、文档、问答记录 | 必须 |
| Redis | 7.x | 6379 | 多轮会话、热点缓存 | 必须 |
| RabbitMQ | 3.13 | 5672 / 15672 | 文档异步入库队列 | 必须 |
| Chroma | 0.5.x | 8001 | 向量存储与检索 | 必须 |
| FastAPI | Python 3.11/3.12 | 8000 | Agent 接口 + SSE | 必须 |
| RabbitMQ Worker | Python | — | 消费入库任务 | 必须 |
| Nginx | 任意稳定版 | 8080 | 反向代理（SSE 配置） | 可选 |

> 注意：Chroma 必须用 **Server 模式** 启动，不要用本地嵌入式模式。因为 API 和 Worker 是两个进程，会抢 SQLite 锁。

---

## 二、方式 A：Docker Compose（推荐）

项目根目录已提供 `docker-compose.yml`，里面包含 MySQL、Redis、RabbitMQ、Chroma。

```bash
cd course-rag
docker compose up -d
docker compose ps
```

启动后的连接信息：

| 服务 | 地址 | 账号 / 密码 |
| --- | --- | --- |
| MySQL | 127.0.0.1:3306 | rag / rag123，库名 course_rag |
| Redis | 127.0.0.1:6379 | 无密码 |
| RabbitMQ | 127.0.0.1:5672 | rag / rag123 |
| RabbitMQ 管理台 | http://127.0.0.1:15672 | rag / rag123 |
| Chroma | http://127.0.0.1:8001 | 无认证 |

验证：

```bash
docker compose logs -f chroma
```

看到 `Uvicorn running on http://0.0.0.0:8000` 类似输出即可。

---

## 三、方式 B：手动安装

### 1. MySQL 8

安装后创建库和账号：

```sql
CREATE DATABASE course_rag CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'rag'@'%' IDENTIFIED BY 'rag123';
GRANT ALL PRIVILEGES ON course_rag.* TO 'rag'@'%';
FLUSH PRIVILEGES;
```

表结构不用手动建，应用启动时会自动创建。

### 2. Redis 7

- Windows 可以用 Memurai，或者直接用 Docker 只跑 Redis：

```bash
docker run -d --name rag-redis -p 6379:6379 redis:7
```

### 3. RabbitMQ 3.13

Windows 需要先装 Erlang，再装 RabbitMQ。装完执行：

```bash
rabbitmq-plugins enable rabbitmq_management
rabbitmqctl add_user rag rag123
rabbitmqctl set_permissions -p / rag ".*" ".*" ".*"
```

管理台：http://127.0.0.1:15672

### 4. Chroma Server

安装完 Python 依赖后，在项目根目录执行：

```bash
chroma run --host 127.0.0.1 --port 8001 --path ./data/chroma
```

保持这个窗口不要关。

---

## 四、配置 DeepSeek

1. 去 DeepSeek 开放平台创建 API Key。
2. 复制配置文件：

```bash
copy .env.example .env
```

3. 编辑 `.env`：

```ini
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-chat
LLM_API_KEY=sk-你的真实Key
```

> `https://api.deepseek.com` 和 `https://api.deepseek.com/v1` 都可以，程序走 OpenAI 兼容协议。

4. 验证 Key 是否可用（PowerShell）：

```powershell
curl.exe https://api.deepseek.com/chat/completions `
  -H "Content-Type: application/json" `
  -H "Authorization: Bearer sk-你的Key" `
  -d "{\"model\":\"deepseek-chat\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

能返回 JSON 就说明 Key 正常。

Agent 默认开启 Function Calling 规划，可按需调整：

```ini
AGENT_MAX_RETRIES=2
AGENT_MAX_TOOL_CALLS=3
AGENT_PLANNER_ENABLED=true
AGENT_PLANNER_TIMEOUT=30
```

如果模型端 Function Calling 不可用，设置 `AGENT_PLANNER_ENABLED=false` 后仍可用规则工具计划完成检索、证据校验和兜底。

---

## 五、Embedding 怎么选（重要）

**DeepSeek 目前只提供对话模型，不提供 Embedding 接口。** 所以向量化必须另外选一个方案，项目支持两种：

### 方案 1：本地 BGE（默认，不花钱）

`.env` 保持：

```ini
EMBEDDING_PROVIDER=local
EMBEDDING_MODEL=BAAI/bge-small-zh-v1.5
```

首次使用需要安装额外依赖（会下载 torch，Windows 约 2GB）：

```bash
pip install -r requirements-embedding.txt
```

首次启动 Worker 时会自动下载模型（约 100MB）。

> 国内网络下载 HuggingFace 模型慢的话，可以先设置镜像再启动 Worker：
>
> ```powershell
> $env:HF_ENDPOINT="https://hf-mirror.com"
> python -m app.worker
> ```

### 方案 2：远程 Embedding API（更轻）

如果你有硅基流动、智谱、OpenAI 等支持 embedding 的 Key：

```ini
EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=BAAI/bge-m3
EMBEDDING_BASE_URL=https://api.siliconflow.cn/v1
EMBEDDING_API_KEY=sk-你的EmbeddingKey
```

> 换 Embedding 模型后向量维度会变，必须清空 Chroma 数据（删掉 Chroma 的 volume 或重建 collection）再重新上传文档。

---

## 六、安装并启动应用

建议 Python 3.11 或 3.12（部分依赖对 3.13 支持不完整）。

```bash
cd course-rag
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

使用本地 Embedding 的话再执行一次：

```bash
pip install -r requirements-embedding.txt
```

启动两个终端：

**终端 1：API**

```bash
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

**终端 2：Worker**

```bash
python -m app.worker
```

首次启动 API 会自动建表，并创建演示账号：

| 账号 | 密码 | 角色 |
| --- | --- | --- |
| teacher | 123456 | 教师 |
| student | 123456 | 学生 |

---

## 七、验证是否部署成功

### 1. 健康检查

浏览器打开：http://127.0.0.1:8000/health

正常返回：

```json
{"status":"ok","services":{"mysql":true,"redis":true,"chroma":true,"rabbitmq":true}}
```

哪一项是 false，就去看对应中间件。

### 2. 打开测试页

http://127.0.0.1:8000/

用 teacher / 123456 登录。

### 3. 跑通完整链路

1. 选择「示例课程」。
2. 上传一个文字版 PDF 或 Markdown。
3. 文档状态 PENDING → PROCESSING → SUCCESS。
4. 在聊天框问文档里的内容，能看到逐字输出和来源。
5. 问一个文档里没有的问题，应该走兜底提示。
6. 追问「它怎么配置」，验证多轮改写。

### 4. 命令行验证（可选）

```bash
# 登录拿 token
curl -X POST http://127.0.0.1:8000/api/auth/login ^
  -H "Content-Type: application/json" ^
  -d "{\"username\":\"teacher\",\"password\":\"123456\"}"
```

---

## 八、Nginx（可选）

如果要用 Nginx 反向代理：

1. 把 `nginx.conf` 放到 Nginx 的 `conf/` 目录。
2. 启动 Nginx。
3. 访问 http://127.0.0.1:8080

关键配置已经在文件里：

```nginx
client_max_body_size 50m;
proxy_buffering off;
proxy_read_timeout 300s;
```

这三项分别解决：上传过大、SSE 被缓冲、流式连接超时。

---

## 九、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| /health 里 mysql=false | 数据库没起或账号密码不对 | 检查 `.env` 的 DATABASE_URL |
| chroma=false | Chroma 没启动或端口不是 8001 | 执行 `chroma run --port 8001` |
| rabbitmq=false | 账号/端口不对 | 检查 `.env` 和 15672 管理台 |
| 上传后一直 PENDING | Worker 没启动 | 运行 `python -m app.worker` |
| 文档 FAILED：扫描件 | PDF 没有文字层 | 换文字版 PDF，或先做 OCR |
| 文档 FAILED：batch size is invalid | Embedding 单次请求条数超厂商上限（DashScope 为 20） | 调小 `.env` 的 `EMBEDDING_BATCH_SIZE`（默认 10），重启 Worker 后点「重建索引」 |
| 回答报 LLM_API_KEY 未配置 | `.env` 没填或没生效 | 检查 `.env` 在项目根目录，重启 API |
| 401 Unauthorized | token 过期（2 小时） | 重新登录 |
| 向量维度不一致 | 换了 Embedding 模型 | 清空 Chroma 后重新入库 |
| 流式输出一次性出来 | 中间有代理缓冲 | Nginx 设置 `proxy_buffering off` |
| Windows 安装依赖失败 | Python 3.13 兼容性 | 换 Python 3.11/3.12 |

---

## 十、最小部署顺序（照着做）

1. `docker compose up -d`（或手动启动 MySQL、Redis、RabbitMQ、Chroma）
2. `copy .env.example .env`，填 DeepSeek Key
3. `pip install -r requirements.txt`
4. `pip install -r requirements-embedding.txt`（用本地向量模型时）
5. 终端 1：`uvicorn app.main:app --port 8000`
6. 终端 2：`python -m app.worker`
7. 打开 http://127.0.0.1:8000/health 确认全绿
8. 打开 http://127.0.0.1:8000/ 上传文档并提问
