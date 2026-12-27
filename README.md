# Course Agent：面向课程资料的受控 Agentic RAG

> 一个把「课程资料入库 → 可信问答 → 评测迭代」跑成闭环的 RAG 智能体。
> 基于 FastAPI + LangGraph 实现：模型只输出工具意图，参数校验、权限控制、证据反思与终止条件全部由后端代码掌控。

## 项目定位

课程资料经常更新、问题又往往需要先定位到具体文档再回答。普通「检索一次就生成」的固定 RAG 在证据不足时容易编造答案，也很难说清答案来自哪一页。

这个项目把两件事放到同一条链路上：

1. **资料侧**：教师上传 PDF / Markdown，异步解析、切分、向量化，形成可重建的课程索引。
2. **问答侧**：学生提问时由 Agent 规划工具、检索证据、反思证据质量，证据不足就有限重试，仍然不足就明确拒答，回答附带来源与页码。

关键设计取向：**模型和数据库之间始终隔一层受控工具**，避免让模型直接持有业务权限。

---

## 核心能力

| 能力 | 实现方式 | 解决的问题 |
| --- | --- | --- |
| 受控规划 | Function Calling 输出工具名与参数，后端做白名单校验 | 模型不能调用未注册工具或越权访问 |
| 证据反思 | 检查命中数量与最高相似度，低于阈值改写查询再检索 | 避免「检索有结果但答非所问」 |
| 有限重试 | `AGENT_MAX_RETRIES` / `AGENT_MAX_TOOL_CALLS` 硬性预算 | 防止规划错误导致长循环和成本失控 |
| 引用溯源 | 同一文档页的所有片段共享一个编号，点击回答中的 `[n]` 跳到来源，核对后可返回原引用位置 | 答案可回溯到原始材料 |
| 我的问答记录 | 在当前课程回看本人已保存的历史问题，按问题关键词查询并翻阅完整答复与当时的来源 | 不依赖临时会话缓存或当前浏览器；只允许本人且仍有课程访问权，不重新生成答案，不保证历史引用仍是最新版 |
| 从历史问答开始复习 | 在当前课程的个人历史记录中跨页勾选带来源的答复，收藏未保存的选中项并仅用所选题闭卷自测 | 按原始问答 ID 去重，保留旧引用页码，不重新核验或调用模型；当前浏览器保存，失败可重试 |
| 复习笔记本 | 收藏完整问答和引用，在当前课程回看或移除 | 保存在当前浏览器，按账号和课程区分，不跨设备同步 |
| 自建复习卡 | 在当前课程复习笔记本手动填写、编辑或移除题目和参考答案，选填参考资料，参与闭卷自测与待复习题单 | 自填参考并非系统核验的课程引用，仅当前浏览器保存，无模型调用 |
| 闭卷自测 | 用带来源的收藏问答和自建复习卡练习，先回想再看参考答案，按自评重练待复习题 | 不调用模型或自动评分 |
| 间隔复习计划 | 在笔记本自主加入/退出卡片，每天仅练到期题；记住后按 1、3、7、14、30 天推进，没记住则明天再练、重置间隔 | 基于浏览器本地日期和自评，仅到期复习更新计划；单人单课程本地保存，无后台提醒、模型评分或跨设备同步 |
| 待复习题 | 自测标记待复习，重开笔记本后只练这些题，记住后移出 | 浏览器内按账号和课程保存，不跨设备同步 |
| 离线复习题单 | 从复习笔记本下载当前课程的待复习题，先看题目，再看文末的参考答案与引用页码 | 生成本地 TXT 文件，无需联网即可打开；不会上传或同步 |
| 确定兜底 | 证据不足时返回明确拒答，而不是自由发挥 | 控制幻觉 |
| 异步入库 | RabbitMQ 解耦上传接口与耗时向量化，文档状态可追踪 | 上传请求不被长任务阻塞 |
| 教师资料待处理列表 | 在当前课程按索引失败、部分页未索引、覆盖未知或排队状态筛选资料 | 不必逐条排查；可在对应资料行继续处理，筛选不改变索引 |
| 教师试查课程资料 | 自建课程教师/管理员可输入示例问题查看最多 5 个索引片段及原始页码 | 仅检索，不生成答案或写问答记录；远程向量配置会发送问题 |
| 保存检索检查题 | 在试查结果选一个预期页，重建索引后可复跑核对 | 每账号、每门课一题，仅当前浏览器保存；按文档 ID 和原始页码核对 |
| PDF 上传前检查 | 选中文件后可检查预计可提取文字的页数和缺页，不创建索引任务 | 预检最多 8 MB、100 页；可跳过直接上传，不做 OCR |
| PDF 页码覆盖 | 教师在资料列表查看已索引页数及未提取到文字的原始页码，必要时上传可选中文字的 PDF | 部分可用的 PDF 仍可检索；旧记录可重新索引补齐覆盖数据，不做 OCR |
| 过程可观测 | SSE 推送 `plan` / `tool_start` / `tool_result` / `reflection` / `token` / `sources` / `done` | 前端可见 Agent 的每一步决策 |
| 降级能力 | 关闭规划器后由规则工具计划接管 | 模型侧不可用时主链路仍可演示 |

---

## 三条闭环

### 闭环一：数据入库闭环

资料一旦上传，状态、索引和缓存保持一致；索引是派生数据，随时可以从原始文档重建。

```mermaid
flowchart LR
    A[教师上传 PDF / Markdown] --> B[保存原件 + MySQL 记录 PENDING]
    B --> C[RabbitMQ 只投递 document_id]
    C --> D[Worker 解析 / 清洗 / 切分]
    D --> E[批量 Embedding]
    E --> F[(Chroma 向量索引)]
    F --> G[更新文档状态与切片数]
    G --> H[清理该课程热点缓存]
    H --> I[资料立即可检索]
```

MySQL 是业务事实源，Chroma 是可重建的派生索引，Redis 只保存可降级的会话与缓存。换 Embedding 模型时清空索引重新入库即可，不触碰业务数据。

### 闭环二：问答与 Agent 闭环

问题进入后先查缓存，未命中才构造 State 进入图；每一步决策都留在 State 里，便于回放和排查。

```mermaid
stateDiagram-v2
    [*] --> plan: 构造 Agent State
    plan --> execute_tools: 工具意图 + 参数校验
    execute_tools --> reflect: 工具观察写入证据
    reflect --> generate: 证据充分
    reflect --> plan: 证据不足且未超预算(改写查询)
    reflect --> fallback: 超过预算仍无证据
    generate --> [*]: SSE 流式回答 + 引用 + 落库
    fallback --> [*]: 明确拒答 + 落库
```

`reflect` 是这条闭环的关键节点：它把「检索到内容」和「检索到可用证据」区分开，决定继续、生成还是停止。

### 闭环三：评测迭代闭环

每次调参或改 Prompt 都能用同一套问题集回归，避免「修好一个例子、弄坏另外三个」。

```mermaid
flowchart LR
    A[Golden 问题集 / Agent 问题集] --> B[检索评测: Recall@K / MRR]
    A --> C[端到端评测: 命中 / 引用 / 拒答 / 重试 / 延迟]
    B --> D[定位薄弱切片与查询]
    C --> E[定位规划与反思阈值问题]
    D --> F[调 chunk / TOP_K / 阈值 / Prompt]
    E --> F
    F --> G[重新入库或重启服务]
    G --> B
    G --> C
```

线上还有用户反馈表（评分 + 评论）绑定问答记录，为下一轮评测集补充真实问题；这一步是**人工驱动的回归**，不是自动改模型。

---

## 技术栈

| 层 | 选型 |
| --- | --- |
| API | FastAPI、Pydantic Settings、Uvicorn |
| Agent | LangGraph（显式 State / 节点 / 条件边）、Function Calling |
| 模型 | DeepSeek 兼容 OpenAI 协议的对话接口 |
| 向量化 | 本地 BGE 或任意 OpenAI 兼容 Embedding 接口 |
| 存储 | MySQL 8（业务事实）、Chroma Server（向量）、Redis 7（会话与缓存） |
| 异步 | RabbitMQ + 独立 Worker |
| 前端 | 原生 HTML/CSS/JS + SSE，可视化 Agent 执行过程 |
| 部署 | Docker Compose、可选 Nginx 反向代理 |

---

## 90 秒样例课程（免密钥，本地）

刚 clone 后不必配置数据库、Docker、模型或安装依赖即可体验课程复习流程：

```shell
python demo/sample_course.py
```

打开终端打印的 `http://127.0.0.1:<端口>/`。这是独立的仅回环演示服务，使用真实前端与合成资料、账号和历史问答：

1. 点击「我的问答记录」，勾选 Recall@5（无来源记录不可选）。
2. 点击「查看更多」，勾选 MRR，再点击「收藏所选并开始闭卷自测」。
3. 先回想问题，再「查看参考答案」，核对样例来源页码；标记一题「待复习」、另一题「记住了」。
4. 返回笔记本，可看到待复习题单。刷新同一地址后，本地笔记仍在。

可用 `python demo/sample_course.py --fail-pagination-once` 体验第一次翻页失败后保留选择、重试的流程。搜索不存在的关键词可查看空状态。

**仅为合成演示，非真实 RAG、登录或 PDF 检索**：不调用模型、不读取真实账号、课程或文件，不提供实时问答和写入接口。服务随机选取仅绑定 127.0.0.1 的本地端口并生成独立样例身份，与正常应用隔离；笔记仅存该演示地址的浏览器中。Ctrl+C 停止，重启生成新样例身份，不自动恢复上次演示笔记。不要公开部署此演示服务。完整项目运行仍按下方快速开始配置。

---

## 快速开始

```powershell
# 1. 环境与依赖（建议 Python 3.11 / 3.12）
python -m venv .venv
.\.venv\Scripts\activate
pip install -r requirements.txt
pip install -r requirements-embedding.txt   # 使用本地 BGE 时

# 2. 配置：复制模板后填写自己的 Key 与中间件地址
Copy-Item .env.example .env

# 3. 启动中间件
docker compose up -d

# 4. 启动 API 与 Worker（两个终端）
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000
.\.venv\Scripts\python.exe -m app.worker
```

打开 <http://127.0.0.1:8000/>，健康检查在 `/health`。
首次启动会建表并创建本地演示账号（账号 `teacher` / `student`，默认口令见 `app/db/seed.py`）。**演示账号与默认口令仅用于本地开发，公开部署前必须修改。** 中间件的完整安装与排错步骤见 [DEPLOY.md](DEPLOY.md)。

> 密钥说明：仓库只提供 `.env.example` 模板，`.env` 已被 `.gitignore` 排除。所有 API Key、数据库口令与 JWT Secret 都从环境变量读取，代码中没有真实凭据。

### 仓库内容说明

本仓库只包含**运行代码与配置模板**，不包含任何开发过程中产生的数据。clone 得到的就是干净的初始状态：

| 内容 | 是否随仓库提供 | 首次启动后的行为 |
| --- | --- | --- |
| `.env`（真实 Key / 口令） | 否，只有 `.env.example` 模板 | 需自行 `Copy-Item .env.example .env` 并填写 |
| 上传的 PDF / Markdown | 否（`data/` 被排除） | `data/uploads/` 按需自动创建 |
| Chroma 向量索引 | 否（`chroma_data/` 被排除） | 由 Worker 根据上传文档重建 |
| MySQL 业务数据 | 否（外部中间件） | `create_all` 建空表，`seed_demo_data` 写入演示账号与示例课程 |
| 问答记录 / 会话 / 缓存 | 否 | 运行时写在 MySQL / Redis 中 |
| 评测结果、切片 dump、个人材料 | 否 | 评测脚本按需重新生成 |

也就是说，别人下载后不会拿到任何真实文档、向量数据、历史问答或个人配置；启动服务后看到的是演示账号 + 示例课程，之后的数据都由使用者自己产生。

---

## 评测与回归

```powershell
# 单元测试：Agent 路由、工具契约、重试、SSE、切分与分批
.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -v

# 前端回归：验证问答引用、失败重试和资料重建索引（Node.js 20+）
node --test tests/test_citation_ui.cjs tests/test_documents_ui.cjs

# 检索评测：Recall@K / MRR，并与字符 n-gram 基线对比
.\.venv\Scripts\python.exe eval\golden_eval.py <你的文字版PDF路径>

# 端到端评测：需先启动 API，统计来源命中、有效引用、拒答率、重试与延迟
.\.venv\Scripts\python.exe eval\run_agent_eval.py --file eval\agent_questions.example.jsonl
```

评测问题集使用 `*.example.jsonl` 模板，真实数据不入库。外部中间件不可用时，仍可运行不依赖网络的单元测试。

---

## 目录结构

```text
app/
  graph/
    state.py        # Agent State 与工具调用结构
    workflow.py     # 节点、条件边、循环与终止
    nodes.py        # plan / execute / reflect / generate / fallback
    prompts.py      # 规划、反思与回答提示词
  services/
    agent_tools.py  # 工具注册、参数校验与执行
    llm_service.py  # Function Calling 与流式生成
    rag_service.py  # 检索、证据合并与上下文构建
    ingest_service.py / embedding_service.py / vector_store.py
  api/              # 鉴权、课程、文档、问答、反馈
  db/               # 模型、会话与演示数据
static/             # 过程可视化页面
tests/              # 分支、工具与 Agent 图测试
eval/               # 检索评测与端到端评测脚本
```

项目理解材料：[PROJECT_START_HERE.md](PROJECT_START_HERE.md)（主链路导读）、[LEARNING_GUIDE.md](LEARNING_GUIDE.md)（完整实现说明）、[DEPLOY.md](DEPLOY.md)（部署与排错）。

---

## 安全设计

- 模型只返回工具名和参数；工具白名单、参数校验、课程范围与用户身份全部在后端执行。
- JWT 鉴权，问答与反馈记录按用户隔离，不能读取他人记录。
- 上传文件校验扩展名、大小与 MD5 去重；消息体只传 `document_id`，不传文件本身。
- 重试次数、工具调用数、上下文长度、请求超时都设上限。
- 证据不足时拒答，避免模型用无关材料生成答案。

## 已知边界

- 课程成员与资源归属校验仍不完整，生产环境需补全。
- 尚无数据库迁移、全链路追踪与生产级监控。
- 评测以检索和引用指标为主，工具轨迹与人工评分可作为补充。
- 扫描版 PDF 未接入 OCR；上传目前只支持 PDF 和 Markdown。
