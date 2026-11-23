# 课程学习 Agent 项目理解入口

这份文档用于第一次系统理解当前项目。目标不是背代码，而是最终能独立回答下面五个问题：

1. 这个系统解决什么问题。
2. 一次文档上传如何进入向量库。
3. 一次课程提问如何经过 Agent 并流式返回。
4. MySQL、Redis、Chroma、RabbitMQ 各自负责什么。
5. 为什么当前实现属于受控 Agentic RAG，而不是普通固定 RAG。

建议先按本文顺序阅读。需要更完整的实现背景时，再查阅 [LEARNING_GUIDE.md](LEARNING_GUIDE.md)；部署与排错步骤见 [DEPLOY.md](DEPLOY.md)。

---

## 一、先建立一句话认识

这是一个面向课程资料的 Agent 问答系统：

- 教师上传 PDF 或 Markdown。
- RabbitMQ 将文档处理任务交给 Worker。
- Worker 解析、切分、生成 Embedding，并写入 Chroma。
- 学生提问时，Agent 规划需要调用的课程工具。
- 工具检索证据，Reflection 判断证据是否充分。
- 证据不足时有限重试，充分时生成带来源的答案。
- SSE 将规划、工具调用、校验、文本和引用逐步推送给浏览器。

最重要的心智模型：

- **MySQL 是业务事实源。**
- **Chroma 是可重建的课程向量索引。**
- **Redis 是短期会话、热点缓存等可降级状态。**
- **RabbitMQ 解耦上传接口与耗时入库任务。**
- **LangGraph 负责 Agent 的状态、分支、重试和终止。**

---

## 二、先认识五个核心概念

### 1. RAG

RAG 是先从业务资料中检索相关内容，再让大模型依据资料回答。它适用于课程资料、产品文档、制度说明等经常更新且需要引用来源的知识。

### 2. Agent

Agent 不是让模型任意执行操作，而是在受控范围内完成以下循环：

1. 根据问题制定工具计划。
2. 调用工具并观察结果。
3. 判断结果是否足够。
4. 决定生成、重试或兜底。

### 3. Function Calling

模型返回“要调用哪个工具、参数是什么”的结构化意图。实际执行、参数校验和权限检查仍由后端代码完成。

### 4. State

State 是节点之间传递的结构化上下文，保存问题、计划、工具结果、证据、反思、重试次数和最终答案。没有 State，就很难追踪 Agent 为什么做出某个决定。

### 5. SSE

SSE 是基于 HTTP 的服务端单向流式推送。当前项目用它推送 Agent 过程事件、文本增量、引用和完成状态。

---

## 三、推荐学习路线

### 路线 A：只有 1 小时

按下面顺序阅读：

1. [README.md](README.md)：了解项目能力和启动方式。
2. [app/graph/state.py](app/graph/state.py)：知道 Agent 保存哪些状态。
3. [app/graph/workflow.py](app/graph/workflow.py)：知道节点和分支。
4. [app/graph/nodes.py](app/graph/nodes.py)：知道每个节点具体做什么。
5. [app/services/agent_tools.py](app/services/agent_tools.py)：知道 Agent 可以调用哪些工具。
6. [app/api/chat.py](app/api/chat.py)：知道一次问答如何通过 SSE 返回。

完成后应能口述：

> 问题进入 API 后，先取会话并查缓存；未命中时构造 State，依次经过 plan、execute_tools、reflect，根据结果进入 generate、retry 或 fallback，最后通过 SSE 返回。

### 路线 B：半天完整理解

按本文第四到第八节依次阅读两条主链路，并在本地完成一次上传和一次问答。

### 路线 C：一天达到可修改水平

完成路线 B 后，再做以下练习：

1. 关闭 `AGENT_PLANNER_ENABLED`，观察规则规划器如何接管。
2. 把 `AGENT_MAX_RETRIES` 改为 0，观察无证据问题的终止路径。
3. 调整 `TOP_K` 和 `SCORE_THRESHOLD`，比较检索结果。
4. 在 `execute_tools_node` 中观察工具观察如何写入 State。
5. 用评测脚本记录修改前后的来源命中和引用比例。

---

## 四、第一阶段：先看懂应用骨架

### 阅读顺序

1. [app/main.py](app/main.py)：FastAPI 应用入口、路由注册、启动流程和健康检查。
2. [app/core/config.py](app/core/config.py)：数据库、Redis、RabbitMQ、Chroma、模型和 Agent 配置。
3. [app/db/models.py](app/db/models.py)：用户、课程、文档、会话、问答记录和反馈表。
4. [app/api/auth.py](app/api/auth.py)：登录和 JWT 签发。
5. [app/api/deps.py](app/api/deps.py)：当前用户解析和教师权限。
6. [app/api/courses.py](app/api/courses.py)：课程查询与创建。

### 这一阶段要回答的问题

- 应用启动时创建了哪些表、初始化了哪些数据？
- JWT 中保存了什么，服务端如何恢复当前用户？
- 文档状态、会话记录和问答记录分别存在哪里？
- 为什么 MySQL 是业务事实源？

### 自测

不查看代码，用三句话说明：

1. 用户如何登录。
2. 登录后请求如何识别身份。
3. 课程和文档的持久化数据在哪里。

---

## 五、第二阶段：追完文档上传与入库链路

这是项目的第一条主链路。

### 阅读顺序

1. [app/api/documents.py](app/api/documents.py)
2. [app/utils/files.py](app/utils/files.py)
3. [app/services/mq_service.py](app/services/mq_service.py)
4. [app/worker.py](app/worker.py)
5. [app/services/ingest_service.py](app/services/ingest_service.py)
6. [app/services/embedding_service.py](app/services/embedding_service.py)
7. [app/services/vector_store.py](app/services/vector_store.py)
8. [app/services/cache_service.py](app/services/cache_service.py)

### 实际流程

1. 浏览器向后端上传 PDF 或 Markdown。
2. `documents.py` 校验课程、教师权限、扩展名、大小和重复 MD5。
3. 原始文件保存到 `data/uploads`。
4. MySQL 创建文档记录，初始状态为 `PENDING`。
5. `mq_service.py` 向 RabbitMQ 发布只包含 `document_id` 的消息。
6. `worker.py` 消费消息并调用 `process_document`。
7. 文档状态变为 `PROCESSING`。
8. `ingest_service.py` 解析 PDF/Markdown，并清洗文本。
9. 使用递归字符切分器生成 chunk。
10. `embedding_service.py` 批量生成向量。
11. `vector_store.py` 删除旧向量，并写入新向量和元数据。
12. MySQL 更新文档状态、片段数量和错误信息。
13. 文档成功后清理该课程热点缓存。

### 关键代码位置

- 上传接口：`app/api/documents.py::upload_document`
- 文档处理：`app/services/ingest_service.py::process_document`
- 文本切分：`app/services/ingest_service.py::extract_chunks`
- 向量写入：`app/services/vector_store.py::add_chunks`
- MQ 消费：`app/services/mq_service.py::consume`

### 这一阶段要回答的问题

- 为什么上传接口返回后，文档不会立即处于 `SUCCESS`？
- 为什么消息里只传 `document_id`，不传整个文件？
- 文档失败后状态如何变化，重试次数保存在哪里？
- 为什么切换 Embedding 模型后必须重新入库？
- `course_id`、`document_id`、文件名和页码在检索时有什么作用？

### 自测

画不画图都可以，但必须能按顺序说出：

> 上传文件、保存元数据、发布 MQ、Worker 消费、解析切分、Embedding、写入 Chroma、更新状态、清理缓存。

---

## 六、第三阶段：追完一次 Agent 问答

这是项目的第二条主链路，也是当前项目的核心。

### 阅读顺序

1. [app/api/chat.py](app/api/chat.py)
2. [app/services/session_service.py](app/services/session_service.py)
3. [app/services/cache_service.py](app/services/cache_service.py)
4. [app/graph/state.py](app/graph/state.py)
5. [app/graph/workflow.py](app/graph/workflow.py)
6. [app/graph/nodes.py](app/graph/nodes.py)
7. [app/services/llm_service.py](app/services/llm_service.py)
8. [app/services/agent_tools.py](app/services/agent_tools.py)
9. [app/services/rag_service.py](app/services/rag_service.py)
10. [app/graph/prompts.py](app/graph/prompts.py)

### 实际流程

1. 前端请求 `POST /api/chat/stream`。
2. `chat.py` 校验 JWT、课程和会话归属。
3. Redis 确保会话元数据存在，并读取最近历史。
4. 先查询热点缓存；命中时直接流式返回缓存答案。
5. 未命中时创建初始 State，包含课程、问题、历史和重试上限。
6. `plan_node` 调用 Function Calling 规划器，选择业务工具。
7. `execute_tools_node` 校验参数并执行工具。
8. 检索证据写入 State，并按文档、页码和片段索引合并去重。
9. `reflect_node` 检查证据数量和最高相似度。
10. 证据不足且未超过重试上限时，生成新查询并回到 `plan`。
11. 证据充分时进入 `generate_node`。
12. `generate_node` 将编号证据、工具摘要、历史和问题拼成 Prompt。
13. 模型通过流式 API 生成答案。
14. `chat.py` 将 Agent 过程、文本和来源转换为 SSE 事件。
15. 问答记录写入 MySQL，用户和助手消息写入 Redis。
16. 有来源且生成成功时写入热点缓存。

### 节点职责

#### `plan`

- 输入：问题、历史、上一轮观察和工具 Schema。
- 输出：意图、工具名、工具参数和规划来源。
- 降级：模型不可用时使用规则规划器。

#### `execute_tools`

- 限制单次工具数量。
- 使用 Pydantic 校验参数。
- 只执行注册过的工具。
- 记录工具结果、错误和耗时。

#### `reflect`

- 普通问答检查是否存在证据，最高相似度是否达到阈值。
- 目录类问题检查是否成功取得课程资料。
- 不足时生成新查询并增加重试次数。
- 超过预算时决定兜底。

#### `generate`

- 只使用合并后的证据和工具观察。
- 要求模型依据资料回答并添加编号引用。
- 通过流式输出文本。

#### `fallback`

- 不再调用生成模型。
- 明确说明证据不足或课程没有可用资料。

### 三个业务工具

- `search_course_materials`：检索课程知识片段。
- `list_course_documents`：查询课程资料元数据——资料列表、索引状态、片段数量，以及资料总数与可用数量（目录类与统计类问题共用这一个工具）。
- `get_session_memory`：按需回捞更早的会话历史（流程状态里只带最近一轮，避免多跳重试时提示词膨胀）。

### 这一阶段要回答的问题

- Planner 和工具执行分别由谁负责？
- 模型为什么不能直接拿到数据库权限？
- Reflection 的判断标准是什么？
- 为什么重试查询必须发生变化？
- 证据充足后，为什么仍要保留来源和页码？
- 热点缓存命中时是否会经过 Agent？

### 自测

必须能不看代码口述：

> 请求经过鉴权和缓存检查后进入 State，Planner 选择工具，工具结果写入 Observation 和 Evidence；Reflection 根据证据阈值决定生成、重试或兜底；生成节点只使用证据回答，最后通过 SSE 返回并持久化。

---

## 七、第四阶段：理解 SSE 与前端联动

### 阅读顺序

1. [app/utils/sse.py](app/utils/sse.py)
2. [app/api/chat.py](app/api/chat.py)
3. [static/app.js](static/app.js)

### 当前事件

- `meta`：会话 ID 和缓存状态。
- `plan`：意图、工具步骤和规划来源。
- `tool_start`：开始执行工具。
- `tool_result`：工具执行摘要和耗时。
- `reflection`：证据是否充分、是否重试。
- `token`：回答文本增量。
- `sources`：文档、页码和相似度。
- `done`：问答记录 ID、耗时、重试次数。
- `error`：生成或链路异常。

### 前端关键逻辑

- `parseSseBlock` 解析 SSE 事件块。
- `sendQuestion` 创建请求流和 AbortController。
- `handleStreamEvent` 分发计划、工具、反思、文本和来源事件。
- 切换会话时终止旧请求，避免回答串流。

### 自测

- 为什么 Nginx 需要关闭代理缓冲？
- 为什么使用 SSE 而不是 WebSocket？
- 用户切换会话后，旧请求如何停止？
- `sources` 为什么需要按文档和页码去重？

---

## 八、第五阶段：测试、评测与部署

### 测试

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -v
```

当前基线为 24 项测试通过，可以在不连接外部中间件的情况下验证 Agent 路由、工具、重试、SSE、切分和 Embedding 分批逻辑。

重点看：

- [tests/test_agent_units.py](tests/test_agent_units.py)：Agent 图、工具、反思、重试与 SSE 事件。
- [tests/test_graph_route.py](tests/test_graph_route.py)：条件边路由。
- [tests/test_chunking.py](tests/test_chunking.py)：文档切分。
- [tests/test_embedding_batch.py](tests/test_embedding_batch.py)：Embedding 分批和顺序恢复。

### 检索评测

```powershell
.\.venv\Scripts\python.exe eval\run_eval.py
```

关注 Recall@K，即期望文档是否出现在前 K 个检索结果中。

### Agent 端到端评测

先启动 API，再运行：

```powershell
.\.venv\Scripts\python.exe eval\run_agent_eval.py
```

脚本通过登录和真实 SSE 问答，统计来源命中、有效引用比例、拒答率、重试次数和延迟。

### 部署

完整中间件配置见 [DEPLOY.md](DEPLOY.md)。如果本机已安装 Docker，可先启动 Compose 中的中间件：

```powershell
docker compose up -d
```

当前 Windows 环境没有 `docker` 命令。若继续使用 `.env` 中配置的远程 MySQL、Redis 和 RabbitMQ，需要先确认这些服务可访问；Chroma 按 `.env` 配置在本机 `8001` 端口运行。服务恢复后启动 API 和 Worker：

```powershell
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000
.\.venv\Scripts\python.exe -m app.worker
```

打开：

- 页面：<http://127.0.0.1:8000/>
- 健康检查：<http://127.0.0.1:8000/health>

`/health` 应重点检查 MySQL、Redis、Chroma 和 RabbitMQ 是否全部为 `true`。

截至 2026-11-02，当前环境尚未启动 API，MySQL、Redis、RabbitMQ 和 Chroma 端口也不可达。此时可以正常阅读代码并运行不依赖外部服务的单元测试，但无法完成真实上传和问答联调。不要将端口不可达误判为 Agent 代码错误。

---

## 九、必须掌握的关键设计问题

### 1. 为什么当前实现属于 Agent

因为系统会根据工具观察决定下一步，而不是固定执行一次检索。Planner、Tools、Reflection、State 和终止条件共同构成受控 Agent 循环。

### 2. 为什么使用 LangGraph

流程存在条件分支和有限循环。LangGraph 将状态、节点和条件边显式表达，便于测试、扩展和排查。

### 3. 为什么需要 RabbitMQ

文档解析、Embedding 和向量写入耗时较长，不适合放在上传请求中同步执行。消息队列提供异步解耦、失败重试和多消费者扩容。

### 4. 为什么同时使用 MySQL、Redis 和 Chroma

三者的职责不同：

- MySQL 保存必须持久化的业务事实。
- Redis 保存可降级的短期状态和缓存。
- Chroma 保存可重建的向量索引。

### 5. 为什么要做证据校验

检索有结果不代表结果足够相关。证据数量和相似度阈值是最低防线，仍不足时拒绝生成，避免模型用无关资料编造答案。

### 6. 为什么工具调用必须由后端执行

模型输出不可信。工具名、参数、用户身份、课程范围和业务权限必须由后端校验，模型不能直接访问数据库或执行任意操作。

### 7. 如何控制 Agent 成本与延迟

- 限制单次工具调用数量。
- 限制最大重试次数。
- 控制 Top-K 和上下文长度。
- 使用热点缓存。
- 对规划、反思和生成设置超时。
- 记录模型调用、重试和耗时。

### 8. 当前实现的主要边界

- 课程成员和资源归属校验仍不完整。
- 尚未引入数据库迁移、全链路追踪和生产级监控。
- Agent 评测以检索和引用指标为主，工具轨迹和人工评分仍可补充。
- 扫描版 PDF 尚未接入 OCR。
- 上传仅支持 PDF 和 Markdown，不支持 DOCX。

理解边界很重要。面试或技术讨论中应明确区分“已实现”和“后续规划”。

---

## 十、建议的代码阅读方法

### 方法一：从请求入口向下追

适合理解接口：

1. 先找 FastAPI 路由。
2. 再找 Service。
3. 最后找数据库、Redis、MQ 或 Chroma。

例如：

```text
POST /api/chat/stream
-> app/api/chat.py::chat_stream
-> app/api/chat.py::_live_stream
-> app/graph/workflow.py::astream_events
-> app/graph/nodes.py::plan_node
```

### 方法二：从数据变化向上追

适合理解状态：

1. 先看 `Document.status` 如何变化。
2. 再看谁修改了状态。
3. 最后追到上传接口或 Worker。

### 方法三：从测试反推行为

适合理解 Agent：

1. 阅读 `tests/test_agent_units.py`。
2. 找到一次成功生成和一次重试耗尽的测试。
3. 对照 `nodes.py` 和 `workflow.py` 理解路由。

---

## 十一、理解程度自测

### Level 1：能讲清定位

- 能用 30 秒说明项目解决什么问题。
- 能解释 RAG、Agent、Function Calling 和 SSE。
- 能说出三个业务工具。

### Level 2：能追完整链路

- 能按顺序讲完文档上传到向量入库。
- 能按顺序讲完一次 Agent 问答。
- 能指出每个阶段涉及的文件和中间件。
- 能解释生成、重试和兜底三个出口。

### Level 3：能修改和验证

- 能新增一个只读工具。
- 能调整 Agent 重试和证据校验策略。
- 能定位检索为空、文档失败或 SSE 中断的原因。
- 能用测试和评测脚本验证修改没有破坏主链路。

### 最终自测题

1. 普通 RAG 和当前 Agentic RAG 的差别是什么？
2. 一篇文章从上传到可检索经历哪些步骤？
3. Planner 为什么不能直接访问数据库？
4. State 中为什么需要保存工具观察和重试次数？
5. Reflection 如何决定生成、重试和兜底？
6. 为什么重试必须产生不同查询？
7. MySQL、Redis、Chroma 各自的数据丢失会有什么影响？
8. 热点缓存什么时候失效？
9. SSE 的哪些事件属于过程事件，哪些属于输出事件？
10. 如果检索结果为空，应从哪几层排查？
11. 如果文档一直处于 `PENDING`，先检查什么？
12. 如果切换 Embedding 模型后检索失败，最可能是什么原因？
13. 如何验证 Agent 修改前后的效果？
14. 当前项目最需要补齐的三个生产能力是什么？

能完整回答以上问题，说明已经具备项目讲解和基础修改能力。

---

## 十二、最短执行清单

### 今天先做

- 阅读 `README.md`。
- 阅读 `app/graph/state.py`、`workflow.py`、`nodes.py`。
- 运行一次单元测试。
- 用 3 分钟口述一次 Agent 问答链路。

### 接着做

- 阅读文档入库链路。
- 启动 API、Worker 和中间件。
- 上传一份不超过 10 页的 Markdown 或文字版 PDF。
- 观察文档状态从 `PENDING` 到 `SUCCESS`。
- 提一个能在文档中找到答案的问题，再提一个找不到答案的问题。

### 最后做

- 看 `static/app.js` 如何解析 SSE。
- 跑一次 `eval/run_agent_eval.py`。
- 用自己的话说明当前项目的三个不足。

完成这些后，项目理解就不再停留在“知道用了什么技术”，而是能讲清“请求怎么走、数据怎么变、失败怎么处理、Agent 为什么这样设计”。
