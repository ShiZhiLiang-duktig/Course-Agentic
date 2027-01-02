// 课程学习智能体前端。
// 这里只保存界面和当前会话状态，业务事实仍由服务端维护。
// 最重要的逻辑是提问发送函数，负责接收并解析服务端事件流。

const state = {
  token: sessionStorage.getItem("yzh_token") || "",
  user: readStoredUser(),
  courses: [],
  courseLoadId: 0,
  currentCourseId: null,
  sessionId: null,
  documents: [],
  documentView: "all",
  documentViewCourse: null,
  documentsLoaded: false,
  selectedFile: null,
  pdfPreviewController: null,
  retrievalController: null,
  pollingTimer: null,
  documentLoadId: 0,
  documentReindexing: new Set(),
  busy: false,
  streamController: null,
};

const $ = (id) => document.getElementById(id);

/** 恢复当前标签页中保存的用户信息。 */
function readStoredUser() {
  try {
    return JSON.parse(sessionStorage.getItem("yzh_user") || "null");
  } catch {
    return null;
  }
}

/** 在创建或替换页面内容后重新渲染图标。 */
function refreshIcons() {
  if (window.lucide) {
    window.lucide.createIcons();
  }
}

/** 将不可信文本转义后插入页面模板。 */
function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

/** 构建请求头，并在已登录时附加访问令牌。 */
function authHeaders(extra = {}) {
  // 访问令牌保存在标签页会话存储中，所有接口请求统一附加。
  const headers = { ...extra };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  return headers;
}

/** 携带认证信息调用接口，并处理登录失效。 */
async function api(path, options = {}) {
  const token = state.token;
  const response = await fetch(path, {
    ...options,
    headers: authHeaders(options.headers || {}),
  });
  if (response.status === 401 && state.token === token) {
    logout(false);
  }
  return response;
}

/** 将接口响应转换为便于界面展示的错误对象。 */
async function responseError(response, fallback) {
  // 将常见接口状态码转换为用户可读提示。
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) return new Error("登录已失效，请重新登录");
  if (response.status === 403) return new Error("当前账号没有执行此操作的权限");
  if (response.status === 404) return new Error("请求的内容不存在");
  if (response.status >= 500) return new Error("服务暂时不可用，请稍后重试");
  return new Error(typeof data.detail === "string" ? data.detail : fallback);
}

/** 在页面角落显示临时通知。 */
function showToast(message, type = "info") {
  const toast = document.createElement("div");
  toast.className = `toast ${type === "error" ? "error" : ""}`;
  toast.innerHTML = `<i data-lucide="${type === "error" ? "circle-alert" : "circle-check"}"></i><span>${escapeHtml(message)}</span>`;
  $("toastRegion").appendChild(toast);
  refreshIcons();
  window.setTimeout(() => toast.remove(), 3600);
}

/** 将后端角色代码转换为中文显示名称。 */
function roleLabel(role) {
  if (role === "TEACHER") return "教师";
  if (role === "ADMIN") return "管理员";
  return "学生";
}

/** 判断当前账号是否具有课程资源管理权限。 */
function isTeacher() {
  return state.user && (state.user.role === "TEACHER" || state.user.role === "ADMIN");
}

/** 返回可读课程名称，并兼容历史数据编码。 */
function courseLabel(name) {
  const known = {
    "绀轰緥璇剧▼": "示例课程",
  };
  return known[name] || name || "未命名课程";
}

/** 返回当前选中的课程对象。 */
function currentCourse() {
  return state.courses.find((course) => Number(course.id) === Number(state.currentCourseId));
}

/** 将字节数转换为简洁的显示文本。 */
function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/** 将接口时间格式化为资料面板使用的简短日期。 */
function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(date);
}

/** 将后端文档状态映射为中文标签和样式类。 */
function statusInfo(status) {
  const map = {
    SUCCESS: { label: "已索引", className: "status-success" },
    PENDING: { label: "排队中", className: "status-pending" },
    PROCESSING: { label: "索引中", className: "status-pending" },
    FAILED: { label: "失败", className: "status-failed" },
  };
  return map[status] || { label: status || "未知", className: "status-pending" };
}

/** 展示已登录工作区，并按角色显示操作控件。 */
function setLoggedInView() {
  // 学生账号隐藏上传、重建索引和删除等管理操作。
  $("authView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  $("userName").textContent = state.user?.username || "访客";
  $("userRole").textContent = roleLabel(state.user?.role);
  $("profileAvatar").textContent = (state.user?.username || "U").slice(0, 1).toUpperCase();
  document.querySelectorAll(".teacher-only").forEach((element) => {
    element.classList.toggle("hidden", !isTeacher());
  });
  renderCourseControls();
}

/** 隐藏工作区并返回登录页面。 */
function setLoggedOutView() {
  $("appView").classList.add("hidden");
  $("authView").classList.remove("hidden");
  document.body.classList.remove("sidebar-open", "context-open");
  $("loginStatus").textContent = "";
  $("password").type = "password";
  refreshIcons();
}

/** 保存访问令牌和用户信息，维持当前标签页登录状态。 */
function saveSession() {
  sessionStorage.setItem("yzh_token", state.token);
  sessionStorage.setItem("yzh_user", JSON.stringify(state.user));
}

/** 中止活动流、清理本地状态并返回登录页面。 */
function logout(showMessage = true) {
  closeCourseRoster();
  closeIssueQueue();
  closeCorrections();
  closePractices();
  correctionDrafts.clear();
  practiceDrafts.clear();
  state.courseLoadId += 1;
  $("refreshCoursesBtn").disabled = false;
  $("courseRosterBtn").classList.add("hidden");
  $("issueQueueBtn").classList.add("hidden");
  $("courseCorrectionsBtn").classList.add("hidden");
  $("coursePracticeBtn").classList.add("hidden");
  closeIndexedPage();
  resetRetrievalPreview();
  $("retrievalPreview").classList.add("hidden");
  closeReviewNotebook();
  closeQaHistory();
  clearSelectedFile();
  state.streamController?.abort();
  state.token = "";
  state.user = null;
  state.courses = [];
  state.currentCourseId = null;
  state.sessionId = null;
  state.documents = [];
  state.documentsLoaded = false;
  state.documentView = "all";
  state.documentViewCourse = null;
  state.documentLoadId += 1;
  state.documentReindexing.clear();
  clearTimeout(state.pollingTimer);
  resetConversation();
  renderCourses();
  renderDocuments();
  $("currentCourseName").textContent = "选择一门课程";
  $("breadcrumbCourse").textContent = "未选择";
  sessionStorage.removeItem("yzh_token");
  sessionStorage.removeItem("yzh_user");
  document.title = "砚知 · 课程知识工作台";
  setLoggedOutView();
  if (showMessage) showToast("已退出当前账号");
}

/** 提交账号密码，保存访问令牌并加载工作区。 */
async function login(event) {
  event.preventDefault();
  const username = $("username").value.trim();
  const password = $("password").value;
  if (!username || !password) return;

  const button = $("loginBtn");
  const label = button.querySelector("span");
  button.disabled = true;
  button.classList.add("is-loading");
  label.textContent = "正在验证";
  $("loginStatus").textContent = "";

  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) {
      if (response.status === 401) throw new Error("账号或密码错误");
      throw await responseError(response, "登录失败，请稍后重试");
    }
    const data = await response.json();
    state.token = data.access_token;
    state.user = data.user;
    saveSession();
    setLoggedInView();
    await loadCourses();
  } catch (error) {
    $("loginStatus").textContent = error.message;
  } finally {
    button.disabled = false;
    button.classList.remove("is-loading");
    label.textContent = "登录工作台";
  }
}

/** 获取可见课程，并选择指定或第一门课程。 */
async function loadCourses(preferredCourseId = null) {
  const loadId = ++state.courseLoadId;
  const token = state.token;
  const stillCurrent = () => loadId === state.courseLoadId && token === state.token;
  $("refreshCoursesBtn").disabled = true;
  try {
    const response = await api("/api/courses");
    if (!response.ok) throw await responseError(response, "课程加载失败");
    const courses = await response.json();
    if (!stillCurrent()) return;
    const previous = state.currentCourseId;
    state.courses = courses;
    const preferred = courses.find(course => Number(course.id) === Number(preferredCourseId));
    const selected = preferred?.id ?? currentCourse()?.id ?? courses[0]?.id ?? null;
    if (selected !== null && previous !== null && Number(selected) === Number(previous)) {
      renderCourses();
      renderCourseControls();
    } else {
      await selectCourse(selected, false);
      if (stillCurrent()) renderCourses();
    }
  } catch (error) {
    if (stillCurrent()) showToast(error.message, "error");
  } finally {
    if (stillCurrent()) $("refreshCoursesBtn").disabled = false;
  }
}

/** 渲染课程导航列表。 */
function renderCourses() {
  const list = $("courseList");
  list.innerHTML = "";
  if (!state.courses.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-note";
    empty.innerHTML = isTeacher()
      ? '<i data-lucide="book-dashed"></i><div><strong>暂无课程</strong><span>创建课程后开始导入资料</span></div>'
      : '<i data-lucide="book-dashed"></i><div><strong>尚未加入课程</strong><span>请联系课程教师添加你的完整用户名，然后刷新课程</span></div>';
    list.appendChild(empty);
    refreshIcons();
    return;
  }

  state.courses.forEach((course) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `course-item ${Number(course.id) === Number(state.currentCourseId) ? "active" : ""}`;
    button.dataset.courseId = course.id;
    button.innerHTML = `
      <span class="course-item-icon"><i data-lucide="book-open"></i></span>
      <span class="course-item-copy">
        <span class="course-item-name">${escapeHtml(courseLabel(course.name))}</span>
        <span class="course-item-meta">课程 #${escapeHtml(course.id)}</span>
      </span>
    `;
    list.appendChild(button);
  });
  refreshIcons();
}

/** 选择课程，重置问答范围并刷新资料。 */
async function selectCourse(courseId, closeSidebar = true) {
  closeCourseRoster();
  closeIssueQueue();
  closeCorrections();
  closePractices();
  closeIndexedPage();
  resetRetrievalPreview();
  closeReviewNotebook();
  closeQaHistory();
  // 切换课程会开始新的问答范围，并刷新对应资料。
  if (courseId === null || courseId === undefined) {
    clearSelectedFile();
    state.currentCourseId = null;
    renderCourseControls();
    resetConversation();
    $("retrievalPreview").classList.add("hidden");
    clearDocumentPolling();
    state.documentLoadId += 1;
    state.documents = [];
    state.documentsLoaded = false;
    state.documentView = "all";
    state.documentViewCourse = null;
    $("currentCourseName").textContent = "选择一门课程";
    $("breadcrumbCourse").textContent = "未选择";
    renderDocuments();
    return;
  }

  const course = state.courses.find((item) => Number(item.id) === Number(courseId));
  if (!course) return;

  if (state.currentCourseId !== Number(course.id)) {
    clearSelectedFile();
    state.documents = [];
    state.documentsLoaded = false;
    state.documentView = "all";
    state.documentViewCourse = null;
    renderDocuments();
  }
  state.currentCourseId = Number(course.id);
  renderCourseControls();
  $("retrievalPreview").classList.toggle("hidden", !canPreviewRetrieval());
  renderRetrievalCheck();
  state.sessionId = null;
  resetConversation();
  renderCourses();
  $("currentCourseName").textContent = courseLabel(course.name);
  $("breadcrumbCourse").textContent = courseLabel(course.name);
  document.title = `${courseLabel(course.name)} · 砚知`;
  if (closeSidebar) document.body.classList.remove("sidebar-open");
  await loadDocuments();
}

/** 停止等待中的文档状态轮询。 */
function clearDocumentPolling() {
  clearTimeout(state.pollingTimer);
  state.pollingTimer = null;
}

/** 加载文档，并在存在未完成索引时继续轮询。 */
async function loadDocuments() {
  // 存在待处理或处理中的文档时继续轮询，以便界面同步后台进度。
  if (!state.currentCourseId) return;
  clearDocumentPolling();
  const requestedCourseId = state.currentCourseId;
  const loadId = ++state.documentLoadId;
  const stillCurrent = () => state.currentCourseId === requestedCourseId && state.documentLoadId === loadId;
  $("docListStatus").textContent = "同步中";

  try {
    const response = await api(`/api/courses/${requestedCourseId}/documents`);
    if (!response.ok) throw await responseError(response, "资料加载失败");
    const documents = await response.json();
    if (!stillCurrent()) return;
    state.documents = documents;
    state.documentsLoaded = true;
    renderDocuments();

    if (documents.some((doc) => ["PENDING", "PROCESSING"].includes(doc.status))) {
      state.pollingTimer = window.setTimeout(loadDocuments, 3000);
    }
  } catch (error) {
    if (!stillCurrent()) return;
    $("docListStatus").textContent = "";
    showToast(error.message, "error");
  }
}

function readPdfCoverage(coverage, minIndexed = 1) {
  const total = coverage?.total_pages;
  const indexed = coverage?.indexed_pages;
  const ranges = coverage?.skipped_ranges;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(indexed) || indexed < minIndexed ||
      total < indexed || !Array.isArray(ranges)) return null;
  let missing = 0;
  let previousEnd = 0;
  const labels = [];
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) return null;
    const [first, last] = range;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first <= previousEnd || last < first || last > total) return null;
    missing += last - first + 1;
    previousEnd = last;
    labels.push(first === last ? String(first) : first + "–" + last);
  }
  if (missing !== total - indexed) return null;
  return { total, indexed, labels };
}

function pdfCoverageLabel(coverage) {
  if (!coverage) return "页码覆盖未知，可重新索引查看。";
  const { total, indexed, labels } = coverage;
  const summary = indexed + "/" + total + " 页已索引";
  return labels.length ? summary + "；第 " + labels.join("、") +
    " 页未提取到可索引文本。如这些页包含课程内容，请上传可选中文字的 PDF。" : summary;
}

const documentViews = {
  all: "全部资料",
  attention: "需处理的资料",
  failed: "索引失败",
  partial: "部分页未索引",
  unknown: "覆盖未知",
  processing: "排队或索引中",
};

function documentWorkType(doc, coverage) {
  if (doc.status === "FAILED") return "failed";
  if (["PENDING", "PROCESSING"].includes(doc.status)) return "processing";
  if (doc.status !== "SUCCESS" || doc.file_type !== "pdf") return "";
  if (!coverage) return "unknown";
  return coverage.labels.length ? "partial" : "";
}

function setDocumentView(value) {
  if (!isTeacher() || !state.currentCourseId || !Object.hasOwn(documentViews, value)) return;
  state.documentView = value;
  state.documentViewCourse = state.currentCourseId;
  renderDocuments();
}

/** 渲染文档卡片、数量统计和教师操作。 */
function renderDocuments() {
  // 文档卡片展示状态、片段数量，并按角色显示操作。
  const list = $("docList");
  list.innerHTML = "";
  const documents = state.documents || [];
  $("docCount").textContent = String(documents.length);
  $("chunkCount").textContent = String(
    documents.reduce((total, doc) => total + Number(doc.chunk_count || 0), 0),
  );
  const teacher = isTeacher();
  const showTriage = teacher && Boolean(state.currentCourseId) && state.documentsLoaded;
  const view = showTriage && state.documentViewCourse === state.currentCourseId ? state.documentView : "all";
  const categories = { failed: 0, partial: 0, unknown: 0, processing: 0 };
  const rows = documents.map(doc => {
    const coverage = teacher && doc.file_type === "pdf" && doc.status === "SUCCESS"
      ? readPdfCoverage(doc.pdf_coverage) : null;
    const type = teacher ? documentWorkType(doc, coverage) : "";
    if (type) categories[type]++;
    return {doc, coverage, type};
  });
  const needsAction = type => type === "failed" || type === "partial" || type === "unknown";
  const visible = rows.filter(({type}) => view === "all" || view === type || (view === "attention" && needsAction(type)));
  const totals = { ...categories, all: documents.length,
    attention: categories.failed + categories.partial + categories.unknown };
  $("documentTriage").classList.toggle("hidden", !showTriage);
  if (showTriage) {
    const select = $("documentView");
    for (const option of select.options ?? []) option.textContent = documentViews[option.value] + "（" + totals[option.value] + "）";
    select.value = view;
  }
  $("emptyDocuments").classList.toggle("hidden", documents.length > 0 || view !== "all");
  $("emptyDocumentView").classList.toggle("hidden", view === "all" || visible.length > 0);
  $("emptyDocumentView").textContent = view === "attention" ? "当前没有需处理的资料。" : "当前筛选没有匹配的资料。";
  $("documentListTitle").textContent = documentViews[view];
  $("docListStatus").textContent = (documents.length || view !== "all") ? `${visible.length} 项` : "";
  updateIndexStatus(documents);

  visible.forEach(({doc, coverage: pageCoverage}) => {
    const status = statusInfo(doc.status);
    const item = document.createElement("article");
    item.className = "document-item";
    item.dataset.documentId = doc.id;
    const failed = doc.status === "FAILED";
    const submitting = state.documentReindexing.has(String(doc.id));
    const inProgress = ["PENDING", "PROCESSING"].includes(doc.status);
    const failureReason = !failed ? "" : /未能提交索引任务|消息队列不可用/.test(doc.error_msg || "")
      ? "索引任务暂未成功提交。"
      : /没有解析出可用文本/.test(doc.error_msg || "")
        ? "未能提取文字，请检查原文是否包含可选中文本。"
        : "未能完成索引，可以重新提交已保存的文件。";
    const coverage = teacher && doc.file_type === "pdf" && doc.status === "SUCCESS"
      ? pdfCoverageLabel(pageCoverage) : "";
    const actions = canPreviewRetrieval()
      ? `<div class="document-actions">
          ${failed ? "" : `<button class="icon-button" type="button" data-doc-action="reindex" title="重新索引"
            aria-label="重新索引" ${inProgress || submitting ? "disabled" : ""}>
            <i data-lucide="refresh-cw"></i>
          </button>`}
          <button class="icon-button" type="button" data-doc-action="delete" title="删除资料" aria-label="删除资料">
            <i data-lucide="trash-2"></i>
          </button>
        </div>`
      : "";
    const inspect = doc.status === "SUCCESS" && canPreviewRetrieval() && safeIndexedPageId(doc.id) &&
      safeIndexedPageId(state.currentCourseId) && ["pdf", "md"].includes(doc.file_type)
      ? `<button class="secondary-button document-retry" type="button" data-doc-action="inspect"
           ${submitting ? "disabled" : ""}>索引原页查阅</button>` : "";
    const retry = failed && canPreviewRetrieval()
      ? `<button class="secondary-button document-retry" type="button" data-doc-action="reindex"
          ${submitting ? "disabled" : ""}>${submitting ? "正在提交…" : "重新索引"}</button>`
      : "";

    item.innerHTML = `
      <span class="document-icon"><i data-lucide="${doc.file_type === "pdf" ? "file-type-2" : "file-text"}"></i></span>
      <div class="document-copy">
        <span class="document-name" title="${escapeHtml(doc.filename)}">${escapeHtml(doc.filename)}</span>
        <span class="document-meta">
          <span>${escapeHtml(formatBytes(doc.size))}</span>
          <span>${escapeHtml(formatDate(doc.created_at))}</span>
          <span>${Number(doc.chunk_count || 0)} 片段</span>
        </span>
        ${failed ? `<span class="document-failure">${failureReason}</span>` : ""}
        ${coverage ? `<span class="document-coverage">${escapeHtml(coverage)}</span>` : ""}
        ${retry}
        ${inspect}
      </div>
      <div class="document-side">
        <span class="status-badge ${status.className}">${escapeHtml(status.label)}</span>
        ${actions}
      </div>
    `;
    list.appendChild(item);
  });
  if (indexedPageSession && (!canPreviewRetrieval() ||
      !documents.some(doc => String(doc.id) === indexedPageSession.id && doc.status === "SUCCESS"))) closeIndexedPage();
  refreshIcons();
}

/** 更新知识库整体索引状态提示。 */
function updateIndexStatus(documents) {
  const status = $("indexStatus");
  const text = $("indexStatusText");
  status.classList.remove("ready", "processing");

  if (!documents.length) {
    text.textContent = "等待资料";
    return;
  }
  const processing = documents.filter((doc) => ["PENDING", "PROCESSING"].includes(doc.status)).length;
  const failed = documents.filter((doc) => doc.status === "FAILED").length;
  const ready = documents.filter((doc) => doc.status === "SUCCESS").length;

  if (processing) {
    status.classList.add("processing");
    text.textContent = `正在索引 ${processing} 份`;
  } else if (failed) {
    status.classList.add("processing");
    text.textContent = `${failed} 份资料异常`;
  } else {
    status.classList.add("ready");
    text.textContent = `${ready} 份资料可用`;
  }
}

/** 对资料面板中的文档执行重新索引或删除。 */
async function changeDocument(documentId, action) {
  if (!canPreviewRetrieval()) return;
  if (action === "inspect") { openIndexedPage(documentId); return; }
  if (action === "delete") {
    const confirmed = window.confirm("确定删除这份资料及其索引吗？此操作无法撤销。");
    if (!confirmed) return;
  }

  if (indexedPageSession?.id === String(documentId)) closeIndexedPage();
  const reindexing = action === "reindex";
  const courseId = state.currentCourseId;
  const key = String(documentId);
  if (reindexing) {
    if (state.documentReindexing.has(key)) return;
    state.documentReindexing.add(key);
    renderDocuments();
  }
  try {
    const response = await api(`/api/documents/${documentId}${reindexing ? "/reindex" : ""}`, {
      method: action === "delete" ? "DELETE" : "POST",
    });
    if (!response.ok) throw await responseError(response, "操作失败");
    if (state.currentCourseId !== courseId) return;
    if (reindexing) {
      const doc = await response.json();
      if (state.currentCourseId !== courseId) return;
      state.documents = state.documents.map((row) => String(row.id) === key ? doc : row);
      renderDocuments();
      if (doc.status === "SUCCESS") showToast("资料索引已完成");
      else if (doc.status === "FAILED") showToast("索引失败，请查看资料状态", "error");
      else showToast("已提交重新索引，等待处理结果");
    } else {
      showToast("资料已删除");
      await loadDocuments();
    }
  } catch (error) {
    if (state.currentCourseId === courseId) showToast(error.message, "error");
  } finally {
    if (reindexing) {
      try {
        // 成败都刷新：可能已经开始处理，也可能仍可重试。
        if (state.currentCourseId === courseId) await loadDocuments();
      } finally {
        state.documentReindexing.delete(key);
        if (state.currentCourseId === courseId) renderDocuments();
      }
    }
  }
}

/** 校验并记录通过选择框或拖拽得到的文件。 */
function chooseFile(file) {
  if (!file) return;
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (!["pdf", "md", "markdown"].includes(extension)) {
    showToast("仅支持 PDF 和 Markdown 文件", "error");
    return;
  }
  resetPdfPreview();
  state.selectedFile = file;
  $("pdfPreviewBtn").classList.toggle("hidden", extension !== "pdf");
  $("selectedFileName").textContent = file.name;
  $("selectedFileSize").textContent = formatBytes(file.size);
  $("selectedFile").classList.remove("hidden");
  $("uploadBtn").classList.remove("hidden");
}

/** 清空文件选择界面和浏览器输入框。 */
function clearSelectedFile() {
  resetPdfPreview();
  $("pdfPreviewBtn").classList.add("hidden");
  state.selectedFile = null;
  $("fileInput").value = "";
  $("selectedFile").classList.add("hidden");
  $("uploadBtn").classList.add("hidden");
}

function resetPdfPreview() {
  state.pdfPreviewController?.abort();
  state.pdfPreviewController = null;
  $("pdfPreviewBtn").disabled = false;
  $("pdfPreviewStatus").textContent = "";
}

function canPreviewRetrieval() {
  const course = currentCourse();
  return Boolean(course && isTeacher() &&
    (state.user.role === "ADMIN" || Number(course.owner_id) === Number(state.user.id)));
}

function renderCourseControls() {
  const manages = canPreviewRetrieval();
  $("courseRosterBtn").classList.toggle("hidden", !manages);
  $("issueQueueBtn").classList.toggle("hidden", !manages);
  $("courseCorrectionsBtn").classList.toggle("hidden", !canReadCorrections());
  $("coursePracticeBtn").classList.toggle("hidden", !canReadPractices());
  if (!canReadPractices()) closePractices();
  else if (practiceSession) renderPracticeComposer(practiceSession);
  if (!canReadCorrections()) closeCorrections();
  else if (correctionSession) renderCorrectionComposer(correctionSession);
  $("uploadSection").classList.toggle("hidden", !manages);
  if (!manages) { closeCourseRoster(); closeIssueQueue(); }
}

let rosterSession = null;

function closeCourseRoster() {
  rosterSession?.controller?.abort();
  rosterSession = null;
  const dialog = $("courseRosterDialog");
  if (dialog.open) dialog.close();
  $("rosterList").replaceChildren();
  $("rosterCourseName").textContent = "";
  $("rosterUsername").value = "";
  $("rosterAddStatus").textContent = "";
  $("rosterStatus").textContent = "";
}

function rosterCurrent(session) {
  return rosterSession === session && state.token === session.token &&
    state.currentCourseId === session.course && canPreviewRetrieval() &&
    $("courseRosterDialog").open;
}

function rosterBusy(busy) {
  $("rosterUsername").disabled = busy;
  $("rosterAddBtn").disabled = busy;
  $("rosterRefreshBtn").disabled = busy;
}

async function loadRoster(session) {
  if (!rosterCurrent(session) || session.controller) return;
  const controller = new AbortController();
  session.controller = controller;
  rosterBusy(true);
  $("rosterList").replaceChildren();
  $("rosterStatus").textContent = "正在加载名单…";
  try {
    const response = await api(`/api/courses/${session.course}/students`, {signal: controller.signal, cache: "no-store"});
    if (!response.ok) throw await responseError(response, "名单加载失败");
    const entries = await response.json();
    if (!rosterCurrent(session)) return;
    for (const student of entries) {
      const item = document.createElement("li");
      item.textContent = student.username;
      $("rosterList").appendChild(item);
    }
    $("rosterStatus").textContent = entries.length ? `已加入 ${entries.length} 名学生` : "暂无学生，请添加已有学生账号。";
  } catch (error) {
    if (rosterCurrent(session)) $("rosterStatus").textContent = error.message + "。请点击刷新名单重试。";
  } finally {
    if (rosterCurrent(session)) {
      session.controller = null;
      rosterBusy(false);
    }
  }
}

function openCourseRoster() {
  if (!canPreviewRetrieval()) return;
  closeCourseRoster();
  const session = { token: state.token, course: state.currentCourseId, controller: null };
  rosterSession = session;
  $("rosterCourseName").textContent = courseLabel(currentCourse().name);
  $("courseRosterDialog").showModal();
  return loadRoster(session);
}

async function submitRosterStudent(event) {
  event.preventDefault();
  const session = rosterSession;
  if (!session || !rosterCurrent(session) || session.controller) return;
  const username = $("rosterUsername").value;
  if (!username.trim() || username.length > 50) {
    $("rosterAddStatus").textContent = "请输入完整学生用户名。";
    return;
  }
  const controller = new AbortController();
  session.controller = controller;
  rosterBusy(true);
  $("rosterAddStatus").textContent = "正在添加…";
  let added = false;
  try {
    const response = await api(`/api/courses/${session.course}/students`, {
      method: "POST", signal: controller.signal,
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({username}),
    });
    if (!response.ok) throw await responseError(response, "添加失败");
    const result = await response.json();
    if (!rosterCurrent(session)) return;
    $("rosterAddStatus").textContent = result.added
      ? `已将 ${result.username} 加入本课程。`
      : `${result.username} 已在本课程中，无需重复添加。`;
    $("rosterUsername").value = "";
    added = true;
  } catch (error) {
    if (rosterCurrent(session)) $("rosterAddStatus").textContent = error.message + "。输入已保留，可重试。";
  } finally {
    if (rosterCurrent(session)) {
      session.controller = null;
      rosterBusy(false);
    }
  }
  if (added && rosterCurrent(session)) await loadRoster(session);
}

// A report is a separate, deliberately shared snapshot; it never exposes the QA record to a teacher.
const issueCategories = {
  MISSING_SOURCE: "没有应有的来源", WRONG_CITATION: "引用资料或页码不正确",
  INSUFFICIENT_EVIDENCE: "证据不足", OTHER: "其他检索问题",
};
let studentIssueSession = null;
let issueQueueSession = null;

function issueText(report) {
  const source = report.shared_source;
  const sourceText = source
    ? `[${source.number}] ${source.filename}${source.page ? " · 第 " + source.page + " 页" : " · 无页码"}`
    : "不发送引用";
  return `类型：${issueCategories[report.category] || report.category}\n说明：${report.description || "（未填写）"}\n原问题：${report.shared_question ?? "不发送原问题"}\n历史引用：${sourceText}`;
}
function renderIssueSnapshot(report) {
  const section = document.createElement("article");
  section.className = "issue-snapshot";
  const status = document.createElement("strong");
  status.textContent = report.status === "HANDLED" ? "已处理" : "待处理";
  const detail = document.createElement("p");
  detail.textContent = issueText(report);
  section.append(status, detail);
  return section;
}

function closeStudentIssue() {
  if (!studentIssueSession) return;
  studentIssueSession.controller?.abort();
  studentIssueSession = null;
  if ($("studentIssueDialog").open) $("studentIssueDialog").close();
  $("studentIssueForm").classList.add("hidden");
  $("studentIssueRetry").classList.add("hidden");
  $("studentIssueStatus").textContent = "";
  $("studentIssueResult").replaceChildren();
  $("issueDescription").value = "";
  $("shareIssueQuestion").checked = false;
  $("shareIssueSource").replaceChildren();
  $("confirmIssueShare").checked = false;
  $("issuePreview").textContent = "";
}

function studentIssueCurrent(session) {
  return studentIssueSession === session && state.token === session.token &&
    state.user?.role === "STUDENT" && historyContextCurrent(session.history) &&
    session.version === session.history.selectionVersion && $("studentIssueDialog").open;
}
function issueDraft(session) {
  const selected = Number($("shareIssueSource").value);
  const source = Number.isInteger(selected) && selected > 0 ? session.record.sources[selected - 1] : null;
  return {
    category: $("issueCategory").value,
    description: $("issueDescription").value.trim(),
    shared_question: $("shareIssueQuestion").checked ? session.record.question : null,
    shared_source: source ? {number: selected, filename: source.filename, page: source.page ?? null} : null,
  };
}
function updateIssuePreview() {
  const session = studentIssueSession;
  if (!session || !studentIssueCurrent(session)) return;
  const draft = issueDraft(session);
  $("issuePreview").textContent = issueText(draft);
  $("issueSubmitBtn").disabled = !session.ready || Boolean(session.controller) || !draft.description ||
    draft.description.length > 500 || !$("confirmIssueShare").checked;
}
function issueFormBusy(busy) {
  for (const id of ["issueCategory", "issueDescription", "shareIssueQuestion", "shareIssueSource", "confirmIssueShare"]) $(id).disabled = busy;
}

function showStudentIssueReport(report, message) {
  const session = studentIssueSession;
  if (!session || !studentIssueCurrent(session)) return;
  session.ready = false;
  $("studentIssueForm").classList.add("hidden");
  $("studentIssueRetry").classList.add("hidden");
  $("studentIssueResult").replaceChildren(renderIssueSnapshot(report));
  $("studentIssueStatus").textContent = message;
}
function openStudentIssue(record, history) {
  if (!historyContextCurrent(history) || state.user?.role !== "STUDENT" || String(state.user.id).startsWith("demo-")) return;
  closeStudentIssue();
  const session = {history, record, version: history.selectionVersion, token: state.token, ready: false, controller: null};
  studentIssueSession = session;
  $("issueCategory").value = "MISSING_SOURCE";
  $("issueDescription").value = "";
  $("shareIssueQuestion").checked = false;
  $("confirmIssueShare").checked = false;
  $("studentIssueResult").replaceChildren();
  const options = $("shareIssueSource");
  const none = document.createElement("option");
  none.value = ""; none.textContent = "不发送引用";
  options.replaceChildren(none);
  record.sources.forEach((source, index) => {
    const choice = document.createElement("option");
    choice.value = String(index + 1);
    choice.textContent = `[${index + 1}] ${source.filename}${source.page ? " · 第 " + source.page + " 页" : " · 无页码"}`;
    options.appendChild(choice);
  });
  options.value = "";
  $("studentIssueForm").classList.add("hidden");
  $("studentIssueDialog").showModal();
  return loadStudentIssue(session);
}
async function loadStudentIssue(session) {
  if (!studentIssueCurrent(session) || session.controller) return;
  const controller = new AbortController();
  session.controller = controller;
  session.ready = false;
  $("studentIssueRetry").classList.add("hidden");
  $("studentIssueForm").classList.add("hidden");
  $("studentIssueResult").replaceChildren();
  $("studentIssueStatus").textContent = "正在查询本条报告…";
  try {
    const response = await api(`/api/courses/${session.history.course}/retrieval-issues/mine/${session.record.id}`, {signal: controller.signal, cache: "no-store"});
    if (!response.ok) throw await responseError(response, "报告查询失败");
    const report = await response.json();
    if (!studentIssueCurrent(session)) return;
    if (report) showStudentIssueReport(report, "本条问答已提交报告，可查看处理状态。");
    else {
      session.ready = true;
      $("studentIssueForm").classList.remove("hidden");
      $("studentIssueStatus").textContent = "尚未提交。请核对发送预览后确认。";
    }
  } catch (error) {
    if (studentIssueCurrent(session)) {
      $("studentIssueStatus").textContent = error.message + "。重新查询后再提交。";
      $("studentIssueRetry").classList.remove("hidden");
    }
  } finally {
    if (studentIssueCurrent(session)) {
      session.controller = null;
      issueFormBusy(false);
      updateIssuePreview();
    }
  }
}
async function submitStudentIssue(event) {
  event.preventDefault();
  const session = studentIssueSession;
  if (!session || !studentIssueCurrent(session) || session.controller || !session.ready) return;
  const draft = issueDraft(session);
  if (!$("confirmIssueShare").checked || !draft.description || draft.description.length > 500) return;
  const controller = new AbortController();
  session.controller = controller;
  issueFormBusy(true);
  updateIssuePreview();
  $("studentIssueStatus").textContent = "正在提交报告…";
  try {
    const response = await api(`/api/courses/${session.history.course}/retrieval-issues/mine/${session.record.id}`, {
      method: "POST", signal: controller.signal, headers: {"Content-Type": "application/json"},
      body: JSON.stringify({category: draft.category, description: draft.description,
        share_question: draft.shared_question !== null, source_number: draft.shared_source?.number ?? null, confirmed: true}),
    });
    if (!response.ok) throw await responseError(response, "报告提交失败");
    const result = await response.json();
    if (!studentIssueCurrent(session)) return;
    showStudentIssueReport(result.report, result.created ? "报告已提交，可在此查看处理状态。" : "本条问答已有报告，未重复提交或覆盖。");
    $("issueDescription").value = "";
    $("issuePreview").textContent = "";
  } catch (error) {
    if (studentIssueCurrent(session)) {
      $("studentIssueStatus").textContent = error.message + "。输入已保留，可再次确认后重试；可能已提交，不会重复写入。";
      $("confirmIssueShare").checked = false;
    }
  } finally {
    if (studentIssueCurrent(session)) {
      session.controller = null;
      issueFormBusy(false);
      updateIssuePreview();
    }
  }
}

function closeIssueQueue() {
  if (!issueQueueSession) return;
  issueQueueSession.controller?.abort();
  issueQueueSession = null;
  if ($("issueQueueDialog").open) $("issueQueueDialog").close();
  $("issueQueueList").replaceChildren();
  $("issueQueueCourse").textContent = "";
  $("issueQueueNotice").textContent = "";
  $("issueQueueStatus").textContent = "";
}
function issueQueueCurrent(session) {
  return issueQueueSession === session && state.token === session.token &&
    session.course === state.currentCourseId && canPreviewRetrieval() && $("issueQueueDialog").open;
}
function issueQueueBusy(busy) {
  $("issueQueueFilter").disabled = busy;
  $("issueQueueRefresh").disabled = busy;
}
function openIssueQueue() {
  if (!canPreviewRetrieval()) return;
  closeIssueQueue();
  const session = {course: state.currentCourseId, token: state.token, controller: null};
  issueQueueSession = session;
  $("issueQueueCourse").textContent = courseLabel(currentCourse().name);
  $("issueQueueFilter").value = "OPEN";
  $("issueQueueDialog").showModal();
  return loadIssueQueue(session);
}
async function loadIssueQueue(session) {
  if (!issueQueueCurrent(session) || session.controller) return;
  const controller = new AbortController();
  const filter = $("issueQueueFilter").value;
  session.controller = controller;
  issueQueueBusy(true);
  $("issueQueueList").replaceChildren();
  $("issueQueueStatus").textContent = "正在加载报告…";
  try {
    const response = await api(`/api/courses/${session.course}/retrieval-issues?status=${filter}`, {signal: controller.signal, cache: "no-store"});
    if (!response.ok) throw await responseError(response, "报告加载失败");
    const queue = await response.json();
    if (!issueQueueCurrent(session)) return;
    for (const report of queue.items) {
      const card = renderIssueSnapshot(report);
      if (filter === "OPEN") {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary-button issue-handle-btn";
        button.textContent = "标记已处理";
        button.addEventListener("click", () => handleIssueReport(session, report.id));
        card.appendChild(button);
      }
      $("issueQueueList").appendChild(card);
    }
    $("issueQueueStatus").textContent = queue.items.length
      ? `当前显示 ${queue.items.length} 条` + (queue.has_more ? (filter === "OPEN" ? "；还有更多待处理报告，处理后刷新。" : "；仅显示最近 50 条已处理报告。") : "。")
      : filter === "OPEN" ? "暂无待处理报告。" : "暂无已处理报告。";
  } catch (error) {
    if (issueQueueCurrent(session)) $("issueQueueStatus").textContent = error.message + "。请刷新重试。";
  } finally {
    if (issueQueueCurrent(session)) {
      session.controller = null;
      issueQueueBusy(false);
    }
  }
}
async function handleIssueReport(session, id) {
  if (!issueQueueCurrent(session) || session.controller || $("issueQueueFilter").value !== "OPEN") return;
  const controller = new AbortController();
  session.controller = controller;
  issueQueueBusy(true);
  $("issueQueueNotice").textContent = "正在更新处理状态…";
  let handled = false;
  try {
    const response = await api(`/api/courses/${session.course}/retrieval-issues/${id}/handled`, {method: "POST", signal: controller.signal});
    if (!response.ok) throw await responseError(response, "状态更新失败");
    const result = await response.json();
    if (!issueQueueCurrent(session)) return;
    if (result.status !== "HANDLED") throw new Error("状态更新未确认");
    handled = true;
    $("issueQueueNotice").textContent = "已标记处理，只更新报告状态。";
  } catch (error) {
    if (issueQueueCurrent(session)) $("issueQueueNotice").textContent = error.message + "。可再次标记或刷新核实。";
  } finally {
    if (issueQueueCurrent(session)) {
      session.controller = null;
      issueQueueBusy(false);
    }
  }
  if (handled && issueQueueCurrent(session)) await loadIssueQueue(session);
}

// Course corrections are independent text; never copied from the private history/report payloads.
const correctionDrafts = new Map();
let correctionSession = null;

function canReadCorrections() {
  return Boolean(currentCourse() && state.user && !String(state.user.id).startsWith("demo-"));
}
function correctionCurrent(session) {
  return correctionSession === session && state.token === session.token &&
    session.course === state.currentCourseId && canReadCorrections() && $("correctionsDialog").open;
}
function correctionScopeKey(session) { return session.token + ":" + session.course; }
function freshCorrectionDraft() { return {title: "", body: "", preview: null, attempted: false}; }
function closeCorrections() {
  if (!correctionSession) return;
  correctionSession.controller?.abort();
  correctionSession = null;
  if ($("correctionsDialog").open) $("correctionsDialog").close();
  $("correctionsCourse").textContent = "";
  $("correctionsList").replaceChildren();
  $("correctionsStatus").textContent = "";
  $("correctionActionStatus").textContent = "";
  $("correctionComposer").classList.add("hidden");
  $("correctionTitle").value = "";
  $("correctionBody").value = "";
  $("correctionPreviewTitle").textContent = "";
  $("correctionPreviewBody").textContent = "";
  $("confirmCorrection").checked = false;
}
function openCorrections() {
  if (!canReadCorrections()) return;
  closeCorrections();
  const session = {token: state.token, course: state.currentCourseId, controller: null, next: null, count: 0, draft: null};
  correctionSession = session;
  if (canPreviewRetrieval()) {
    const key = correctionScopeKey(session);
    session.draft = correctionDrafts.get(key) || freshCorrectionDraft();
    correctionDrafts.set(key, session.draft);
  }
  $("correctionsCourse").textContent = courseLabel(currentCourse().name);
  $("confirmCorrection").checked = false;
  $("correctionsDialog").showModal();
  renderCorrectionComposer(session);
  if (session.draft?.attempted) $("correctionActionStatus").textContent = "上次发布结果未确认，请用同一预览重试或刷新核实列表。";
  return loadCorrections(session);
}
function renderCorrectionComposer(session) {
  if (!correctionCurrent(session)) return;
  const draft = session.draft;
  const manages = Boolean(draft && canPreviewRetrieval());
  $("correctionComposer").classList.toggle("hidden", !manages);
  if (!manages) {
    $("correctionTitle").value = "";
    $("correctionBody").value = "";
    $("correctionPreviewTitle").textContent = "";
    $("correctionPreviewBody").textContent = "";
    $("confirmCorrection").checked = false;
    return;
  }
  $("correctionDraftForm").classList.toggle("hidden", Boolean(draft.preview));
  $("correctionPreviewPanel").classList.toggle("hidden", !draft.preview);
  $("correctionTitle").value = draft.title;
  $("correctionBody").value = draft.body;
  $("correctionPreviewTitle").textContent = draft.preview?.title || "";
  $("correctionPreviewBody").textContent = draft.preview?.body || "";
  syncCorrectionControls();
}
function syncCorrectionControls() {
  const session = correctionSession;
  if (!session || !correctionCurrent(session)) return;
  const draft = session.draft;
  const busy = Boolean(session.controller);
  $("refreshCorrectionsBtn").disabled = busy;
  $("moreCorrectionsBtn").disabled = busy || !session.next;
  $("moreCorrectionsBtn").classList.toggle("hidden", !session.next);
  const manages = Boolean(draft && canPreviewRetrieval());
  $("correctionTitle").disabled = busy || !manages;
  $("correctionBody").disabled = busy || !manages;
  $("correctionPreviewBtn").disabled = busy || !manages;
  $("editCorrectionBtn").disabled = busy || !manages || Boolean(draft?.attempted);
  $("discardCorrectionBtn").disabled = busy || !manages;
  $("discardCorrectionBtn").classList.toggle("hidden", !draft?.attempted);
  $("confirmCorrection").disabled = busy || !manages || !draft?.preview;
  $("publishCorrectionBtn").disabled = busy || !manages || !draft?.preview || !$("confirmCorrection").checked;
}
function updateCorrectionDraft() {
  const session = correctionSession;
  if (!session || !correctionCurrent(session) || !canPreviewRetrieval() || !session.draft ||
      session.draft.preview || session.controller) return;
  session.draft.title = $("correctionTitle").value;
  session.draft.body = $("correctionBody").value;
}
function correctionRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
function previewCorrection(event) {
  event.preventDefault();
  const session = correctionSession;
  if (!session || !correctionCurrent(session) || session.controller || !session.draft || !canPreviewRetrieval()) return;
  const draft = session.draft;
  if (draft.preview) return;
  updateCorrectionDraft();
  const title = draft.title.trim(), body = draft.body.trim();
  if (!title || !body || title.length > 100 || body.length > 2000) {
    $("correctionActionStatus").textContent = "请填写有效标题和正文。";
    return;
  }
  try {
    draft.preview = {title, body, request_id: correctionRequestId()};
  } catch {
    $("correctionActionStatus").textContent = "此浏览器无法创建安全发布标识，未发布。";
    return;
  }
  $("confirmCorrection").checked = false;
  $("correctionActionStatus").textContent = "仅预览，尚未发布。";
  renderCorrectionComposer(session);
}
function editCorrection() {
  const session = correctionSession;
  if (!session || !correctionCurrent(session) || session.controller || !session.draft || !canPreviewRetrieval() ||
      session.draft.attempted) return;
  session.draft.preview = null;
  $("confirmCorrection").checked = false;
  $("correctionActionStatus").textContent = "已返回编辑，需再次预览确认。";
  renderCorrectionComposer(session);
}
function discardCorrectionDraft() {
  const session = correctionSession;
  if (!session || !correctionCurrent(session) || session.controller || !session.draft?.attempted || !canPreviewRetrieval()) return;
  if (!window.confirm("请先刷新列表核实结果。放弃草稿不会撤回可能已发布的勘误，确定放弃此草稿？")) return;
  session.draft = freshCorrectionDraft();
  correctionDrafts.set(correctionScopeKey(session), session.draft);
  $("confirmCorrection").checked = false;
  $("correctionActionStatus").textContent = "草稿已放弃；未更改服务器勘误。";
  renderCorrectionComposer(session);
}

async function publishCorrection() {
  const session = correctionSession;
  if (!session || !correctionCurrent(session) || session.controller || !session.draft?.preview ||
      !canPreviewRetrieval() || !$("confirmCorrection").checked) return;
  const controller = new AbortController();
  session.controller = controller;
  session.draft.attempted = true;
  syncCorrectionControls();
  $("correctionActionStatus").textContent = "正在发布勘误…";
  let success = false;
  try {
    const response = await api(`/api/courses/${session.course}/corrections`, {
      method: "POST", signal: controller.signal, headers: {"Content-Type": "application/json"},
      body: JSON.stringify({...session.draft.preview, confirmed: true}),
    });
    if (!response.ok) throw await responseError(response, "勘误发布失败");
    const result = await response.json();
    if (!correctionCurrent(session)) return;
    if (result.correction?.id !== session.draft.preview.request_id) throw new Error("发布结果未确认");
    $("correctionActionStatus").textContent = result.correction.withdrawn_at
      ? "该发布已撤回，重试不会恢复。"
      : result.created ? "已发布，本课程成员刷新即可查看。" : "该勘误已发布，未重复创建。";
    session.draft = freshCorrectionDraft();
    correctionDrafts.set(correctionScopeKey(session), session.draft);
    success = true;
  } catch (error) {
    if (correctionCurrent(session)) {
      $("correctionActionStatus").textContent = error.message + "。发布结果未确认，内容已保留；请再次确认并使用同一预览重试，不会重复创建。";
    }
  } finally {
    if (correctionCurrent(session)) {
      session.controller = null;
      $("confirmCorrection").checked = false;
      renderCorrectionComposer(session);
    }
  }
  if (success && correctionCurrent(session)) await loadCorrections(session);
}
function correctionCard(session, correction) {
  const card = document.createElement("article");
  card.className = "correction-entry";
  const title = document.createElement("h3");
  title.textContent = correction.title;
  const date = document.createElement("p");
  date.className = "review-local-note";
  const published = new Date(correction.published_at);
  date.textContent = "发布时间：" + (Number.isNaN(published.getTime()) ? "未知" : published.toLocaleString());
  const body = document.createElement("p");
  body.textContent = correction.body;
  card.append(title, date, body);
  if (canPreviewRetrieval()) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "secondary-button correction-withdraw-btn";
    button.textContent = "撤回勘误";
    button.addEventListener("click", () => withdrawCorrection(session, correction.id));
    card.appendChild(button);
  }
  return card;
}
async function loadCorrections(session, more = false) {
  if (!correctionCurrent(session) || session.controller || (more && !session.next)) return;
  const controller = new AbortController();
  session.controller = controller;
  const cursor = more ? session.next : null;
  if (!more) {
    session.next = null; session.count = 0;
    $("correctionsList").replaceChildren();
  }
  syncCorrectionControls();
  $("correctionsStatus").textContent = more ? "正在加载更多勘误…" : "正在加载课程勘误…";
  try {
    const response = await api(`/api/courses/${session.course}/corrections${cursor ? "?before_id=" + encodeURIComponent(cursor) : ""}`,
      {signal: controller.signal, cache: "no-store"});
    if (!correctionCurrent(session)) return;
    if (!response.ok) {
      if (response.status === 403 || response.status === 404) {
        session.next = null; session.count = 0;
        $("correctionsList").replaceChildren();
      }
      throw await responseError(response, "勘误加载失败");
    }
    const page = await response.json();
    if (!correctionCurrent(session)) return;
    if (!Array.isArray(page.items) || !(page.next_before_id === null || typeof page.next_before_id === "string")) {
      throw new Error("勘误列表格式异常");
    }
    for (const correction of page.items) $("correctionsList").appendChild(correctionCard(session, correction));
    session.count += page.items.length;
    session.next = page.next_before_id;
    $("correctionsStatus").textContent = session.count
      ? `已加载 ${session.count} 条勘误。` + (session.next ? "可继续查看更多。" : "已到末尾。")
      : "本课程暂无已发布勘误。";
  } catch (error) {
    if (correctionCurrent(session)) $("correctionsStatus").textContent = error.message +
      (more && session.next ? "。保留已有结果，可重试查看更多。" : "。请刷新列表重试。");
  } finally {
    if (correctionCurrent(session)) { session.controller = null; syncCorrectionControls(); }
  }
}
async function withdrawCorrection(session, id) {
  if (!correctionCurrent(session) || session.controller || !canPreviewRetrieval()) return;
  if (!window.confirm("确认撤回此勘误？刷新后课程成员将不再看见；已被查看或复制的文字无法收回。")) return;
  const controller = new AbortController();
  session.controller = controller;
  syncCorrectionControls();
  $("correctionActionStatus").textContent = "正在撤回勘误…";
  let withdrawn = false;
  try {
    const response = await api(`/api/courses/${session.course}/corrections/${id}/withdraw`,
      {method: "POST", signal: controller.signal});
    if (!response.ok) throw await responseError(response, "撤回失败");
    const result = await response.json();
    if (!correctionCurrent(session)) return;
    if (result.id !== id || !result.withdrawn_at) throw new Error("撤回结果未确认");
    withdrawn = true;
    $("correctionActionStatus").textContent = "已撤回，成员刷新后不再展示。";
  } catch (error) {
    if (correctionCurrent(session)) $("correctionActionStatus").textContent = error.message + "。可再次撤回或刷新核实。";
  } finally {
    if (correctionCurrent(session)) { session.controller = null; syncCorrectionControls(); }
  }
  if (withdrawn && correctionCurrent(session)) await loadCorrections(session);
}


// Instructor-authored practice; the student self-check is private and local.
const practiceDrafts = new Map();
let practiceSession = null;

function canReadPractices() {
  return Boolean(currentCourse() && state.user && Number.isSafeInteger(state.user.id) && state.user.id > 0 &&
    Number.isSafeInteger(state.currentCourseId) && state.currentCourseId > 0);
}
function practiceCurrent(session) {
  return practiceSession === session && state.token === session.token &&
    session.account === String(state.user?.id) && session.course === state.currentCourseId && canReadPractices() && $("practicesDialog").open;
}
function practiceScopeKey(session) { return session.token + ":" + session.course; }
function freshPracticeDraft() { return {title: "", question: "", reference_answer: "", preview: null, attempted: false}; }
const PRACTICE_RETRY_LIMIT = 60;
const PRACTICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function practiceRetryKey(session) { return "yzh_practice_retry_v1:" + session.account + ":" + session.course; }
function validPracticeRetryDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}
function readPracticeRetryQueue(session) {
  const queue = JSON.parse(localStorage.getItem(practiceRetryKey(session)) ?? "[]");
  if (!Array.isArray(queue) || queue.length > PRACTICE_RETRY_LIMIT ||
      !queue.every(item => item && typeof item.id === "string" && PRACTICE_UUID.test(item.id) &&
        validPracticeRetryDate(item.due) && Object.keys(item).length === 2) ||
      new Set(queue.map(item => item.id)).size !== queue.length) throw new Error("待重练记录无效");
  return queue;
}
function retryStudentCurrent(session) {
  return Boolean(session && practiceCurrent(session) && state.user.role === "STUDENT");
}
function retryDateFor(queue, id) { return queue.find(item => item.id === id)?.due ?? null; }
// Merge with the latest other entries, but never overwrite a changed selection from another tab.
function changePracticeRetry(session, id, expected, due) {
  if (!retryStudentCurrent(session)) return "当前课程已切换";
  const queue = readPracticeRetryQueue(session);
  if (retryDateFor(queue, id) !== expected) return "另一页面已修改该安排，请刷新核对后重试";
  if (due === expected) return null; // unchanged, no duplicate
  if (due !== null && expected === null && queue.length >= PRACTICE_RETRY_LIMIT) return "待重练已达 60 项，请先移除一项";
  const next = queue.filter(item => item.id !== id);
  if (due !== null) next.push({id, due});
  localStorage.setItem(practiceRetryKey(session), JSON.stringify(next));
  return null;
}
function syncPracticeRetrySummary(session) {
  const student = retryStudentCurrent(session);
  $("practiceRetryToolbar").classList.toggle("hidden", !student || session.view !== "all");
  if (!student) return;
  try {
    const queue = readPracticeRetryQueue(session), due = queue.filter(item => item.due <= reviewDate()).length;
    $("practiceRetryOpenBtn").textContent = "待重练（到期 " + due + "）";
    $("practiceRetrySummary").textContent = "共 " + queue.length + " 项 · 仅本浏览器";
  } catch {
    $("practiceRetryOpenBtn").textContent = "待重练";
    $("practiceRetrySummary").textContent = "无法读取待重练，请打开后重试";
  }
}
function clearPracticeRetryDetail(session) {
  session.retryController?.abort();
  session.retryController = null;
  session.retrySelection = null;
  $("practiceRetryDetail").replaceChildren();
}
function openPracticeRetryQueue() {
  const session = practiceSession;
  if (!retryStudentCurrent(session)) return;
  session.controller?.abort();
  session.controller = null;
  session.view = "retry";
  session.next = null; session.count = 0;
  $("practicesList").replaceChildren();
  $("practicesStatus").textContent = "";
  $("practicePublishedPanel").classList.add("hidden");
  $("practiceRetryPanel").classList.remove("hidden");
  syncPracticeRetrySummary(session);
  renderPracticeRetryQueue(session);
}
function backToPublishedPractices() {
  const session = practiceSession;
  if (!retryStudentCurrent(session)) return;
  clearPracticeRetryDetail(session);
  $("practiceRetryList").replaceChildren();
  $("practiceRetryStatus").textContent = "";
  session.view = "all";
  $("practiceRetryPanel").classList.add("hidden");
  $("practicePublishedPanel").classList.remove("hidden");
  syncPracticeRetrySummary(session);
  return loadPractices(session);
}
function retryButton(text, className, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-button " + className;
  button.textContent = text;
  button.addEventListener("click", action);
  return button;
}
function renderPracticeRetryQueue(session, notice = "") {
  if (!retryStudentCurrent(session) || session.view !== "retry") return;
  clearPracticeRetryDetail(session);
  const list = $("practiceRetryList");
  list.replaceChildren();
  let queue;
  try { queue = readPracticeRetryQueue(session); }
  catch {
    $("practiceRetryStatus").textContent = "无法读取待重练，原记录未改动，请检查浏览器存储后刷新重试。";
    return;
  }
  const today = reviewDate();
  queue.sort((a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id));
  const due = queue.filter(item => item.due <= today).length;
  $("practiceRetryStatus").textContent = (notice ? notice + "。" : "") +
    (!queue.length ? "暂无待重练。可在已发布练习查看参考答案后选择「明天再练」。"
      : "到期 " + due + " 项，未到期 " + (queue.length - due) + " 项。" +
        (!due ? "今日暂无到期练习。" : "请选择到期练习。"));
  for (const [index, item] of queue.entries()) {
    const row = document.createElement("article");
    row.className = "practice-entry correction-entry practice-retry-row";
    const label = document.createElement("p");
    label.textContent = "安排 " + (index + 1) + " · " + item.due + (item.due <= today ? "（已到期）" : "（未到期）");
    row.append(label, retryButton(item.due <= today ? "打开重练" : "查看安排", "practice-retry-read", () => {
      return readPracticeRetryItem(session, item);
    }), retryButton("移出待重练", "practice-retry-remove", () => {
      return removePracticeRetryItem(session, item);
    }));
    list.appendChild(row);
  }
}
function removePracticeRetryItem(session, item) {
  if (!retryStudentCurrent(session) || session.view !== "retry") return;
  try {
    const warning = changePracticeRetry(session, item.id, item.due, null);
    if (warning) {
      renderPracticeRetryQueue(session, warning);
      return;
    }
    renderPracticeRetryQueue(session, "已移出待重练");
  } catch {
    $("practiceRetryStatus").textContent = "无法移除，原安排保留，请重试。";
  }
}
async function readPracticeRetryItem(session, item) {
  if (!retryStudentCurrent(session) || session.view !== "retry") return;
  clearPracticeRetryDetail(session);
  try {
    if (retryDateFor(readPracticeRetryQueue(session), item.id) !== item.due) {
      renderPracticeRetryQueue(session, "安排已变化，请核对");
      return;
    }
  } catch {
    $("practiceRetryStatus").textContent = "无法读取待重练，原记录未改动，请刷新重试。";
    return;
  }
  const controller = new AbortController();
  session.retryController = controller;
  session.retrySelection = item;
  const current = () => retryStudentCurrent(session) && session.view === "retry" && session.retryController === controller;
  const detail = $("practiceRetryDetail");
  detail.textContent = "正在核验并加载练习…";
  try {
    const response = await api(`/api/courses/${session.course}/practice/${item.id}`,
      {signal: controller.signal, cache: "no-store"});
    if (!current()) return;
    const result = await response.json().catch(() => null);
    if (!current()) return;
    if (retryDateFor(readPracticeRetryQueue(session), item.id) !== item.due) {
      renderPracticeRetryQueue(session, "安排已变化，请核对");
      return;
    }
    if (response.status === 404 && result?.detail?.code === "practice_unavailable") {
      detail.textContent = "练习已不可用（可能已撤回），不展示旧内容。";
      detail.appendChild(retryButton("移出此安排", "practice-retry-remove-current", () => removePracticeRetryItem(session, item)));
      return;
    }
    if (!response.ok) throw new Error(response.status === 403 || response.status === 404
      ? "无法访问课程，未核实练习状态" : "暂时无法加载练习");
    if (!validPracticeItem(result) || result.id !== item.id) throw new Error("练习返回格式异常");
    detail.replaceChildren();
    if (item.due > reviewDate()) {
      const label = document.createElement("p");
      label.textContent = "安排：" + result.title + " · " + item.due + " 到期，届时可从这里重练。";
      detail.append(label, retryButton("移出此安排", "practice-retry-remove-current", () => removePracticeRetryItem(session, item)));
    } else {
      detail.appendChild(practiceCard(session, result, item));
    }
  } catch (error) {
    if (current()) {
      detail.textContent = (error.message || "暂时无法加载练习") + "。安排保留，可重试。";
      detail.appendChild(retryButton("重试加载", "practice-retry-retry", () => readPracticeRetryItem(session, item)));
    }
  } finally {
    if (current()) session.retryController = null;
  }
}

function closePractices() {
  if (!practiceSession) return;
  practiceSession.controller?.abort();
  clearPracticeRetryDetail(practiceSession);
  practiceSession = null;
  if ($("practicesDialog").open) $("practicesDialog").close();
  $("practiceRetryToolbar").classList.add("hidden");
  $("practiceRetryPanel").classList.add("hidden");
  $("practiceRetryList").replaceChildren();
  $("practiceRetryStatus").textContent = "";
  $("practiceRetrySummary").textContent = "";
  $("practicePublishedPanel").classList.remove("hidden");
  $("practicesCourse").textContent = "";
  $("practicesList").replaceChildren();
  $("practicesStatus").textContent = "";
  $("practiceActionStatus").textContent = "";
  $("practiceComposer").classList.add("hidden");
  $("practiceTitle").value = "";
  $("practiceQuestion").value = "";
  $("practiceAnswer").value = "";
  $("practicePreviewTitle").textContent = "";
  $("practicePreviewQuestion").textContent = "";
  $("practicePreviewAnswer").textContent = "";
  $("confirmPractice").checked = false;
}
function openPractices() {
  if (!canReadPractices()) return;
  closePractices();
  const session = {token: state.token, account: String(state.user.id), course: state.currentCourseId, controller: null, retryController: null, retrySelection: null, view: "all", next: null, count: 0, draft: null};
  practiceSession = session;
  if (canPreviewRetrieval()) {
    const key = practiceScopeKey(session);
    session.draft = practiceDrafts.get(key) || freshPracticeDraft();
    practiceDrafts.set(key, session.draft);
  }
  $("practicesCourse").textContent = courseLabel(currentCourse().name);
  $("confirmPractice").checked = false;
  $("practicesDialog").showModal();
  renderPracticeComposer(session);
  syncPracticeRetrySummary(session);
  if (session.draft?.attempted) $("practiceActionStatus").textContent = "上次发布结果未确认，请用同一预览重试或刷新核实列表。";
  return loadPractices(session);
}
function renderPracticeComposer(session) {
  if (!practiceCurrent(session)) return;
  const draft = session.draft;
  const manages = Boolean(draft && canPreviewRetrieval());
  $("practiceComposer").classList.toggle("hidden", !manages);
  if (!manages) {
    $("practiceTitle").value = "";
    $("practiceQuestion").value = "";
    $("practiceAnswer").value = "";
    $("practicePreviewTitle").textContent = "";
    $("practicePreviewQuestion").textContent = "";
    $("practicePreviewAnswer").textContent = "";
    $("confirmPractice").checked = false;
    return;
  }
  $("practiceDraftForm").classList.toggle("hidden", Boolean(draft.preview));
  $("practicePreviewPanel").classList.toggle("hidden", !draft.preview);
  $("practiceTitle").value = draft.title;
  $("practiceQuestion").value = draft.question;
  $("practiceAnswer").value = draft.reference_answer;
  $("practicePreviewTitle").textContent = draft.preview?.title || "";
  $("practicePreviewQuestion").textContent = draft.preview?.question || "";
  $("practicePreviewAnswer").textContent = draft.preview?.reference_answer || "";
  syncPracticeControls();
}
function syncPracticeControls() {
  const session = practiceSession;
  if (!session || !practiceCurrent(session)) return;
  const draft = session.draft;
  const busy = Boolean(session.controller);
  $("refreshPracticesBtn").disabled = busy;
  $("morePracticesBtn").disabled = busy || !session.next;
  $("morePracticesBtn").classList.toggle("hidden", !session.next);
  const manages = Boolean(draft && canPreviewRetrieval());
  $("practiceTitle").disabled = busy || !manages;
  $("practiceQuestion").disabled = busy || !manages;
  $("practiceAnswer").disabled = busy || !manages;
  $("practicePreviewBtn").disabled = busy || !manages;
  $("editPracticeBtn").disabled = busy || !manages || Boolean(draft?.attempted);
  $("discardPracticeBtn").disabled = busy || !manages;
  $("discardPracticeBtn").classList.toggle("hidden", !draft?.attempted);
  $("confirmPractice").disabled = busy || !manages || !draft?.preview;
  $("publishPracticeBtn").disabled = busy || !manages || !draft?.preview || !$("confirmPractice").checked;
}
function updatePracticeDraft() {
  const session = practiceSession;
  if (!session || !practiceCurrent(session) || !canPreviewRetrieval() || !session.draft ||
      session.draft.preview || session.controller) return;
  session.draft.title = $("practiceTitle").value;
  session.draft.question = $("practiceQuestion").value;
  session.draft.reference_answer = $("practiceAnswer").value;
}
function previewPractice(event) {
  event.preventDefault();
  const session = practiceSession;
  if (!session || !practiceCurrent(session) || session.controller || !session.draft || !canPreviewRetrieval()) return;
  const draft = session.draft;
  if (draft.preview) return;
  updatePracticeDraft();
  const title = draft.title.trim(), question = draft.question.trim(), reference_answer = draft.reference_answer.trim();
  if (!title || !question || !reference_answer || title.length > 100 || question.length > 1000 || reference_answer.length > 2000) {
    $("practiceActionStatus").textContent = "请填写有效标题、问题和参考答案。";
    return;
  }
  try {
    draft.preview = {title, question, reference_answer, request_id: correctionRequestId()};
  } catch {
    $("practiceActionStatus").textContent = "此浏览器无法创建安全发布标识，未发布。";
    return;
  }
  $("confirmPractice").checked = false;
  $("practiceActionStatus").textContent = "仅预览，尚未发布。";
  renderPracticeComposer(session);
}
function editPractice() {
  const session = practiceSession;
  if (!session || !practiceCurrent(session) || session.controller || !session.draft || !canPreviewRetrieval() ||
      session.draft.attempted) return;
  session.draft.preview = null;
  $("confirmPractice").checked = false;
  $("practiceActionStatus").textContent = "已返回编辑，需再次预览确认。";
  renderPracticeComposer(session);
}
function discardPracticeDraft() {
  const session = practiceSession;
  if (!session || !practiceCurrent(session) || session.controller || !session.draft?.attempted || !canPreviewRetrieval()) return;
  if (!window.confirm("请先刷新列表核实结果。放弃草稿不会撤回可能已发布的练习，确定放弃此草稿？")) return;
  session.draft = freshPracticeDraft();
  practiceDrafts.set(practiceScopeKey(session), session.draft);
  $("confirmPractice").checked = false;
  $("practiceActionStatus").textContent = "草稿已放弃；未更改服务器练习。";
  renderPracticeComposer(session);
}

async function publishPractice() {
  const session = practiceSession;
  if (!session || !practiceCurrent(session) || session.controller || !session.draft?.preview ||
      !canPreviewRetrieval() || !$("confirmPractice").checked) return;
  const controller = new AbortController();
  session.controller = controller;
  session.draft.attempted = true;
  syncPracticeControls();
  $("practiceActionStatus").textContent = "正在发布练习…";
  let success = false;
  try {
    const response = await api(`/api/courses/${session.course}/practice`, {
      method: "POST", signal: controller.signal, headers: {"Content-Type": "application/json"},
      body: JSON.stringify({...session.draft.preview, confirmed: true}),
    });
    if (!response.ok) throw await responseError(response, "练习发布失败");
    const result = await response.json();
    if (!practiceCurrent(session)) return;
    if (result.practice?.id !== session.draft.preview.request_id ||
        result.practice.title !== session.draft.preview.title ||
        result.practice.question !== session.draft.preview.question ||
        result.practice.reference_answer !== session.draft.preview.reference_answer) throw new Error("发布结果未确认");
    $("practiceActionStatus").textContent = result.practice.withdrawn_at
      ? "该发布已撤回，重试不会恢复。"
      : result.created ? "已发布，本课程成员刷新即可查看。" : "该练习已发布，未重复创建。";
    session.draft = freshPracticeDraft();
    practiceDrafts.set(practiceScopeKey(session), session.draft);
    success = true;
  } catch (error) {
    if (practiceCurrent(session)) {
      $("practiceActionStatus").textContent = error.message + "。发布结果未确认，内容已保留；请再次确认并使用同一预览重试，不会重复创建。";
    }
  } finally {
    if (practiceCurrent(session)) {
      session.controller = null;
      $("confirmPractice").checked = false;
      renderPracticeComposer(session);
    }
  }
  if (success && practiceCurrent(session)) await loadPractices(session);
}
function validPracticeItem(item) {
  return item && typeof item.id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.id) &&
    typeof item.title === "string" && typeof item.question === "string" &&
    typeof item.reference_answer === "string" && item.withdrawn_at === null;
}
function practiceCard(session, practice, retryItem = null) {
  const cardCurrent = () => practiceCurrent(session) && (retryItem ? session.view === "retry" && session.retrySelection === retryItem : session.view === "all");
  const card = document.createElement("article");
  card.className = "practice-entry correction-entry";
  const title = document.createElement("h3");
  title.textContent = practice.title;
  const date = document.createElement("p");
  date.className = "review-local-note";
  const published = new Date(practice.published_at);
  date.textContent = "发布时间：" + (Number.isNaN(published.getTime()) ? "未知" : published.toLocaleString());
  const question = document.createElement("p");
  question.textContent = "练习题：" + practice.question;
  card.append(title, date, question);
  const answer = document.createElement("p");
  answer.className = "practice-reference hidden";
  const reveal = document.createElement("button");
  reveal.type = "button"; reveal.className = "secondary-button practice-reveal-btn";
  reveal.textContent = "查看教师参考答案";
  reveal.setAttribute("aria-expanded", "false");
  let revealed = false;
  reveal.addEventListener("click", () => {
    if (!cardCurrent()) return;
    revealed = !revealed;
    answer.classList.toggle("hidden", !revealed);
    answer.textContent = revealed ? "教师参考答案：" + practice.reference_answer : "";
    reveal.textContent = revealed ? "隐藏教师参考答案" : "查看教师参考答案";
    reveal.setAttribute("aria-expanded", String(revealed));
    syncProgress();
    syncRetry();
  });
  card.append(reveal, answer);
  // Only the student's browser stores the voluntary self-check. No write API.
  const progress = document.createElement("p");
  progress.className = "review-local-note practice-progress";
  progress.setAttribute("role", "status");
  const complete = document.createElement("button");
  complete.type = "button"; complete.className = "secondary-button practice-complete-btn";
  let completed = false, readable = false;
  const student = state.user.role === "STUDENT";
  const key = "yzh_practice_done_v1:" + session.account + ":" + session.course + ":" + practice.id;
  const readProgress = () => {
    const value = localStorage.getItem(key);
    if (value !== null && value !== "1") throw new Error("invalid completion");
    return value === "1";
  };
  function syncProgress(notice = "") {
    if (!student || !cardCurrent()) return;
    try { completed = readProgress(); readable = true; }
    catch { readable = false; }
    progress.textContent = readable
      ? (completed ? "已自评完成（仅本浏览器）" : "待练习（仅本浏览器）") + (notice ? "。" + notice : "")
      : "无法读取本地完成状态，请检查浏览器存储后刷新重试。";
    complete.textContent = completed ? "撤销完成" : "标记已自评完成";
    complete.disabled = !readable || (!completed && !revealed);
  }
  const retryStatus = document.createElement("p");
  retryStatus.className = "review-local-note practice-retry-card-status";
  retryStatus.setAttribute("role", "status");
  const schedule = retryButton("明天再练", "practice-retry-schedule-btn", () => {
    if (!cardCurrent() || state.user.role !== "STUDENT" || !revealed || !retryReadable) return;
    const tomorrow = reviewDate(1);
    try {
      const warning = changePracticeRetry(session, practice.id, scheduledDate, tomorrow);
      if (warning) {
        syncRetry(warning);
        return;
      }
      if (retryItem) renderPracticeRetryQueue(session, "已安排 " + tomorrow + " 再练");
      else {
        syncRetry("已安排明天再练");
        syncPracticeRetrySummary(session);
      }
    } catch { syncRetry("无法保存，原安排保留，请重试"); }
  });
  let scheduledDate = null, retryReadable = false;
  function syncRetry(notice = "") {
    if (!student || !cardCurrent()) return;
    try {
      scheduledDate = retryDateFor(readPracticeRetryQueue(session), practice.id);
      if (retryItem && scheduledDate !== retryItem.due) {
        retryReadable = false;
        retryStatus.textContent = "该安排已变化，请刷新待重练后重新打开。";
        schedule.disabled = true;
        return;
      }
      retryReadable = true;
    } catch { retryReadable = false; }
    retryStatus.textContent = retryReadable
      ? (scheduledDate ? "下次重练：" + scheduledDate : "尚未安排重练") + (notice ? "。" + notice : "")
      : "无法读取待重练，原安排未改动，请刷新重试。";
    schedule.disabled = !retryReadable || !revealed || scheduledDate === reviewDate(1);
  }
  if (student) {
    complete.addEventListener("click", () => {
      if (!cardCurrent() || state.user.role !== "STUDENT" || !readable || (!completed && !revealed)) return;
      const old = completed;
      try {
        if (readProgress() !== old) {
          syncProgress("另一页面已修改，请核对后再操作。");
          return;
        }
        if (old) localStorage.removeItem(key);
        else localStorage.setItem(key, "1");
      } catch {
        syncProgress("未能保存，请重试。");
        return;
      }
      syncProgress();
    });
    card.append(progress, complete);
    syncProgress();
    card.append(retryStatus, schedule);
    if (retryItem) card.appendChild(retryButton("移出待重练", "practice-retry-remove-current", () => removePracticeRetryItem(session, retryItem)));
    syncRetry();
  }
  if (canPreviewRetrieval()) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "secondary-button practice-withdraw-btn";
    button.textContent = "撤回练习";
    button.addEventListener("click", () => withdrawPractice(session, practice.id));
    card.appendChild(button);
  }
  return card;
}
async function loadPractices(session, more = false) {
  if (!practiceCurrent(session) || session.view !== "all" || session.controller || (more && !session.next)) return;
  const controller = new AbortController();
  session.controller = controller;
  const current = () => practiceCurrent(session) && session.view === "all" && session.controller === controller;
  syncPracticeRetrySummary(session);
  const cursor = more ? session.next : null;
  if (!more) {
    session.next = null; session.count = 0;
    $("practicesList").replaceChildren();
  }
  syncPracticeControls();
  $("practicesStatus").textContent = more ? "正在加载更多练习…" : "正在加载课程练习…";
  try {
    const response = await api(`/api/courses/${session.course}/practice${cursor ? "?before_id=" + encodeURIComponent(cursor) : ""}`,
      {signal: controller.signal, cache: "no-store"});
    if (!current()) return;
    if (!response.ok) {
      if (response.status === 403 || response.status === 404) {
        session.next = null; session.count = 0;
        $("practicesList").replaceChildren();
      }
      throw await responseError(response, "练习加载失败");
    }
    const page = await response.json();
    if (!current()) return;
    if (!Array.isArray(page.items) || !page.items.every(validPracticeItem) ||
        !(page.next_before_id === null || typeof page.next_before_id === "string")) {
      throw new Error("练习列表格式异常");
    }
    for (const practice of page.items) $("practicesList").appendChild(practiceCard(session, practice));
    session.count += page.items.length;
    session.next = page.next_before_id;
    $("practicesStatus").textContent = session.count
      ? `已加载 ${session.count} 条练习。` + (session.next ? "可继续查看更多。" : "已到末尾。")
      : "本课程暂无已发布练习。";
  } catch (error) {
    if (current()) $("practicesStatus").textContent = error.message +
      (more && session.next ? "。保留已有结果，可重试查看更多。" : "。请刷新列表重试。");
  } finally {
    if (current()) { session.controller = null; syncPracticeControls(); }
  }
}
async function withdrawPractice(session, id) {
  if (!practiceCurrent(session) || session.controller || !canPreviewRetrieval()) return;
  if (!window.confirm("确认撤回此练习？刷新后课程成员将不再看见；已被查看或复制的文字无法收回。")) return;
  const controller = new AbortController();
  session.controller = controller;
  syncPracticeControls();
  $("practiceActionStatus").textContent = "正在撤回练习…";
  let withdrawn = false;
  try {
    const response = await api(`/api/courses/${session.course}/practice/${id}/withdraw`,
      {method: "POST", signal: controller.signal});
    if (!response.ok) throw await responseError(response, "撤回失败");
    const result = await response.json();
    if (!practiceCurrent(session)) return;
    if (result.id !== id || !result.withdrawn_at) throw new Error("撤回结果未确认");
    withdrawn = true;
    $("practiceActionStatus").textContent = "已撤回，成员刷新后不再展示。";
  } catch (error) {
    if (practiceCurrent(session)) $("practiceActionStatus").textContent = error.message + "。可再次撤回或刷新核实。";
  } finally {
    if (practiceCurrent(session)) { session.controller = null; syncPracticeControls(); }
  }
  if (withdrawn && practiceCurrent(session)) await loadPractices(session);
}

// A page lookup is a transient, scope-bound view of the current index.
let indexedPageSession = null;
// Existing document/course APIs use JSON numbers; never request a rounded bigint.
function safeIndexedPageId(id) {
  return Number.isSafeInteger(id) && id > 0;
}
function closeIndexedPage() {
  const session = indexedPageSession;
  indexedPageSession = null;
  session?.controller?.abort();
  if (!session) return;
  $("indexedPageChunks").replaceChildren();
  $("indexedPageStatus").textContent = "";
  $("indexedPageDocument").textContent = "";
  $("indexedPageDialog").close();
}

function indexedPageCurrent(session) {
  return indexedPageSession === session && state.token === session.token &&
    state.currentCourseId === session.course && canPreviewRetrieval() &&
    $("indexedPageDialog").open;
}

function openIndexedPage(documentId) {
  if (!canPreviewRetrieval() || !safeIndexedPageId(state.currentCourseId)) return;
  const doc = state.documents.find(item => String(item.id) === String(documentId));
  if (!doc || !safeIndexedPageId(doc.id) || doc.status !== "SUCCESS" || !["pdf", "md"].includes(doc.file_type) ||
      state.documentReindexing.has(String(doc.id))) return;
  closeIndexedPage();
  const coverage = doc.file_type === "pdf" ? readPdfCoverage(doc.pdf_coverage) : null;
  const total = doc.file_type === "md" ? 1 : coverage?.total ?? null;
  indexedPageSession = {token: state.token, course: state.currentCourseId, id: String(doc.id), controller: null, total};
  $("indexedPageDocument").textContent = doc.filename;
  const input = $("indexedPageNumber");
  input.value = "1";
  input.max = String(Math.min(total ?? 1000000, 1000000));
  input.readOnly = doc.file_type === "md";
  $("indexedPageStatus").textContent = doc.file_type === "md" ? "Markdown 按第 1 页查阅。" :
    total ? `原始 PDF 共 ${total} 页，可按原页码查阅。` : "旧索引未记录 PDF 总页数，可输入原页码尝试查阅。";
  $("indexedPageChunks").replaceChildren();
  $("indexedPageSubmit").disabled = false;
  $("indexedPageDialog").showModal();
}

async function runIndexedPage(event) {
  event?.preventDefault();
  const session = indexedPageSession;
  if (!session || !indexedPageCurrent(session) || session.controller) return;
  const raw = $("indexedPageNumber").value;
  const page = Number(raw);
  $("indexedPageChunks").replaceChildren();
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(page) || page < 1 ||
      page > Math.min(session.total ?? 1000000, 1000000)) {
    $("indexedPageStatus").textContent = "请输入资料范围内的正整数原页码（最多 1000000）。";
    return;
  }
  const controller = new AbortController();
  session.controller = controller;
  $("indexedPageSubmit").disabled = true;
  $("indexedPageStatus").textContent = "正在读取索引片段…";
  try {
    const response = await api(`/api/courses/${session.course}/documents/${session.id}/indexed-page?page=${page}`,
      {cache: "no-store", signal: controller.signal});
    if (!response.ok) throw await responseError(response, "查阅失败");
    const result = await response.json();
    if (!indexedPageCurrent(session) || session.controller !== controller) return;
    if (String(result.document_id) !== session.id || result.page !== page ||
        !["unknown", "markdown", "recorded_indexed", "recorded_skipped"].includes(result.coverage) ||
        !Array.isArray(result.chunks) || result.chunks.length > 20 || typeof result.limited !== "boolean" ||
        !result.chunks.every((c, i) => Number.isSafeInteger(c.chunk_index) && c.chunk_index >= 0 &&
          (!i || c.chunk_index > result.chunks[i-1].chunk_index) && typeof c.text === "string" &&
          typeof c.truncated === "boolean" && Array.from(c.text).length <= 1200)) throw new Error("查阅结果异常");
    const hints = {unknown: "PDF 原页覆盖未知。", markdown: "Markdown 统一为第 1 页。",
      recorded_indexed: "覆盖记录标记该页已索引。", recorded_skipped: "覆盖记录标记该页未索引。"};
    $("indexedPageStatus").textContent = `第 ${page} 页：${hints[result.coverage]}` +
      (result.chunks.length ? `本次读取 ${result.chunks.length} 个索引片段。` : "当前索引未返回片段，不代表原件没有文字。") +
      (result.limited ? "片段超过展示上限，只展示本次取回的部分片段。" : "");
    for (const chunk of result.chunks) {
      const row = document.createElement("li");
      const title = document.createElement("strong");
      title.textContent = `片段 #${chunk.chunk_index + 1}${chunk.truncated ? "（文本截断）" : ""}`;
      const excerpt = document.createElement("p");
      excerpt.textContent = chunk.text;
      row.appendChild(title);
      row.appendChild(excerpt);
      $("indexedPageChunks").appendChild(row);
    }
  } catch (error) {
    if (indexedPageCurrent(session) && session.controller === controller)
      $("indexedPageStatus").textContent = error.message + "，可重新查阅或刷新资料状态。";
  } finally {
    if (indexedPageCurrent(session) && session.controller === controller) {
      session.controller = null;
      $("indexedPageSubmit").disabled = false;
    }
  }
}

function indexedPageInputChanged() {
  const session = indexedPageSession;
  if (!session) return;
  session.controller?.abort();
  session.controller = null;
  $("indexedPageChunks").replaceChildren();
  $("indexedPageSubmit").disabled = false;
  $("indexedPageStatus").textContent = "页码已更改，请查阅当前页。";
}

function resetRetrievalPreview() {
  state.retrievalController?.abort();
  state.retrievalController = null;
  $("retrievalPreview").open = false;
  $("retrievalQuestion").value = "";
  $("retrievalBtn").disabled = false;
  $("retrievalStatus").textContent = "";
  $("retrievalHits").replaceChildren();
  $("retrievalSaved").replaceChildren();
  $("retrievalSaveStatus").textContent = "";
}

function retrievalCheckKey() {
  return `yzh_retrieval_check_v1:${state.user.id}:${state.currentCourseId}`;
}

function readRetrievalCheck() {
  const value = JSON.parse(localStorage.getItem(retrievalCheckKey()) ?? "null");
  if (value === null) return null;
  if (typeof value.question !== "string" || !value.question.trim() || value.question.length > 500 ||
      typeof value.filename !== "string" || !value.filename || value.filename.length > 255 ||
      !Number.isSafeInteger(value.document_id) || value.document_id <= 0 ||
      !Number.isSafeInteger(value.page) || value.page <= 0) throw new Error("检查题记录无效");
  return value;
}

function renderRetrievalCheck() {
  const panel = $("retrievalSaved");
  panel.replaceChildren();
  if (!canPreviewRetrieval()) return;
  let check;
  try { check = readRetrievalCheck(); }
  catch {
    panel.textContent = "无法读取本浏览器的检查题，原记录未覆盖。";
    return;
  }
  const title = document.createElement("p");
  title.textContent = check
    ? `已保存：「${check.question}」→ ${check.filename} 第 ${check.page} 页（仅当前浏览器）`
    : "可从试查结果选一个有页码的片段，保存为本课程的检查题。请勿保存个人信息。";
  panel.appendChild(title);
  if (!check) return;
  for (const [label, action] of [
    ["重新检查", () => runRetrievalPreview(null, check)],
    ["移除检查题", () => {
      try {
        localStorage.removeItem(retrievalCheckKey());
        $("retrievalSaveStatus").textContent = "已移除检查题。";
        renderRetrievalCheck();
      } catch { $("retrievalSaveStatus").textContent = "无法移除，原记录未改动。"; }
    }],
  ]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary-button";
    button.textContent = label;
    button.addEventListener("click", action);
    panel.appendChild(button);
  }
}

function saveRetrievalCheck(check) {
  try {
    if (readRetrievalCheck()) {
      $("retrievalSaveStatus").textContent = "每门课可保存一题。请先移除旧检查题。";
      return;
    }
    localStorage.setItem(retrievalCheckKey(), JSON.stringify(check));
    $("retrievalSaveStatus").textContent = "已保存检查题。";
    renderRetrievalCheck();
  } catch { $("retrievalSaveStatus").textContent = "无法保存检查题，原记录未改动。"; }
}

async function runRetrievalPreview(event, expected = null) {
  event?.preventDefault();
  if (!canPreviewRetrieval() || state.retrievalController) return;
  const question = expected?.question ?? $("retrievalQuestion").value.trim();
  const course = state.currentCourseId;
  if (!question || question.length > 500) {
    $("retrievalStatus").textContent = "请输入 1–500 字的试查问题。";
    return;
  }
  const controller = new AbortController();
  state.retrievalController = controller;
  const stillCurrent = () => state.retrievalController === controller && state.currentCourseId === course;
  $("retrievalBtn").disabled = true;
  $("retrievalHits").replaceChildren();
  $("retrievalStatus").textContent = "正在试查来源…";
  try {
    const response = await api(`/api/courses/${course}/documents/retrieval-preview`, {
      method: "POST", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({question, ...(expected ? {expected_document_id: expected.document_id} : {})}), signal: controller.signal,
    });
    if (!response.ok) throw await responseError(response, "试查失败");
    const result = await response.json();
    if (!stillCurrent()) return;
    if (!Array.isArray(result.hits) || typeof result.has_indexed_documents !== "boolean") throw new Error("试查结果不完整");
    $("retrievalStatus").textContent = !result.has_indexed_documents ? "还没有已完成索引的资料，请先上传或等待索引。" :
      result.hits.length ? `「${question}」：命中 ${result.hits.length} 个片段，仅供核对，不能保证支持答案。` :
      "未检索到片段，可换个问法再试。";
    if (expected) {
      if (typeof result.expected_available !== "boolean") throw new Error("检查结果不完整");
      const rank = result.hits.findIndex(hit => hit.document_id === expected.document_id && hit.page === expected.page);
      const outcome = !result.expected_available ? "预期资料已删除或尚未完成索引。" :
        rank < 0 ? "预期页未命中前 5 个片段。" : `预期页命中第 ${rank+1} 个片段。`;
      $("retrievalStatus").textContent = `「${question}」· ${expected.filename} 第 ${expected.page} 页：${outcome}`;
    }
    for (const hit of result.hits) {
      const row = document.createElement("li");
      const title = document.createElement("strong");
      title.textContent = `${hit.filename} · ${hit.page ? "第 " + hit.page + " 页" : "页码未知"}`;
      const excerpt = document.createElement("p");
      excerpt.textContent = hit.snippet;
      row.appendChild(title);
      row.appendChild(excerpt);
      if (!expected && Number.isSafeInteger(hit.document_id) && hit.document_id > 0 &&
          Number.isSafeInteger(hit.page) && hit.page > 0) {
        const save = document.createElement("button");
        save.type = "button";
        save.className = "secondary-button";
        save.textContent = "设为预期页";
        save.addEventListener("click", () => {
          if (!canPreviewRetrieval() || state.currentCourseId !== course) return;
          saveRetrievalCheck({question, document_id:hit.document_id, page:hit.page, filename:hit.filename});
        });
        row.appendChild(save);
      }
      $("retrievalHits").appendChild(row);
    }
  } catch (error) {
    if (stillCurrent()) $("retrievalStatus").textContent = error.message + "。可重试，问题已保留。";
  } finally {
    if (state.retrievalController === controller) {
      state.retrievalController = null;
      $("retrievalBtn").disabled = false;
    }
  }
}

/** 可选的上传前检查，不提交索引。 */
async function checkSelectedPdf() {
  const file = state.selectedFile;
  const course = state.currentCourseId;
  if (!isTeacher() || !course || !file || !/\.pdf$/i.test(file.name) || state.pdfPreviewController) return;

  const controller = new AbortController();
  const stillCurrent = () => state.pdfPreviewController === controller &&
    state.currentCourseId === course && state.selectedFile === file;
  state.pdfPreviewController = controller;
  const button = $("pdfPreviewBtn");
  const status = $("pdfPreviewStatus");
  button.disabled = true;
  status.textContent = "正在检查可提取文字…";
  const form = new FormData();
  form.append("file", file);
  try {
    const response = await api(`/api/courses/${course}/documents/pdf-preview`, {
      method: "POST", body: form, signal: controller.signal,
    });
    if (!response.ok) throw await responseError(response, "PDF 检查失败");
    const result = await response.json();
    if (!stillCurrent()) return;
    const coverage = readPdfCoverage({ ...result, indexed_pages: result?.text_pages }, 0);
    if (!coverage) throw new Error("检查结果不完整");
    const { total, indexed, labels } = coverage;
    const skipped = labels.length ? ` 第 ${labels.join("、")} 页未提取到文字。` : "";
    const guidance = !indexed ? "建议先换成可选中文字的 PDF。" :
      labels.length ? "如果这些页包含课程内容，建议换成可选中文字的 PDF。" : "";
    status.textContent = `预计 ${indexed}/${total} 页可提取文字，尚未建立索引。${skipped}${guidance}`;
  } catch (error) {
    if (stillCurrent()) status.textContent = `${error.message}。可重试检查、换文件或直接上传。`;
  } finally {
    if (state.pdfPreviewController === controller) {
      state.pdfPreviewController = null;
      button.disabled = false;
    }
  }
}

/** 上传所选资料文件并启动后台入库任务。 */
async function uploadDocument() {
  // 接口会快速返回，文档在后台任务消费消息前保持待处理状态。
  if (!state.selectedFile || !state.currentCourseId) return;
  const course = state.currentCourseId;
  const file = state.selectedFile;
  const button = $("uploadBtn");
  if (button.disabled) return;
  const label = button.querySelector("span");
  button.disabled = true;
  label.textContent = "正在提交索引";

  const form = new FormData();
  form.append("file", file);

  try {
    const response = await api(`/api/courses/${course}/documents`, {
      method: "POST",
      body: form,
    });
    if (!response.ok) throw await responseError(response, "上传失败，请稍后重试");
    const document = await response.json();
    if (state.currentCourseId === course && state.selectedFile === file) clearSelectedFile();
    showToast(`《${document.filename}》已进入索引队列`);
    if (state.currentCourseId === course) await loadDocuments();
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    button.disabled = false;
    label.textContent = "上传并建立索引";
  }
}

/** 清空当前会话并中止活动回答流。 */
function resetConversation() {
  state.streamController?.abort();
  state.streamController = null;
  state.sessionId = null;
  state.busy = false;
  $("messageList").innerHTML = "";
  $("emptyState").classList.remove("hidden");
  $("chatStatus").textContent = "";
  $("question").value = "";
  resizeQuestionInput();
  $("sendBtn").disabled = false;
}

/** 创建一条用户或助手消息，并返回对应页面元素。 */
function addMessage(role, text = "") {
  // 助手消息在正文上方展示智能体过程轨迹。
  $("emptyState").classList.add("hidden");
  const wrapper = document.createElement("article");
  wrapper.className = `message ${role}${role === "assistant" && !text ? " streaming" : ""}`;
  wrapper.innerHTML = `
    <span class="message-avatar">${role === "assistant" ? "知" : escapeHtml((state.user?.username || "我").slice(0, 1).toUpperCase())}</span>
    <div class="message-content">
      <span class="message-label">${role === "assistant" ? "砚知" : "你"}</span>
      ${role === "assistant" ? '<div class="agent-timeline hidden" aria-live="polite"></div>' : ""}
      <div class="message-bubble"></div>
    </div>
  `;
  const bubble = wrapper.querySelector(".message-bubble");
  bubble.textContent = text;
  $("messageList").appendChild(wrapper);
  scrollConversation();
  return {
    wrapper,
    bubble,
    content: wrapper.querySelector(".message-content"),
    timeline: wrapper.querySelector(".agent-timeline"),
  };
}

/** 保持会话滚动到最新内容。 */
function scrollConversation() {
  const conversation = $("conversation");
  window.requestAnimationFrame(() => {
    conversation.scrollTop = conversation.scrollHeight;
  });
}

/** 在助手回答下方展示去重后的引用来源。 */
function renderSources(message, sources) {
  // 后端顺序对应回答引用编号；网页只按原顺序标号，不重新排序。
  message.content.querySelector(".source-list")?.remove();
  message.content.querySelector(".citation-return")?.remove();
  if (!Array.isArray(sources) || !sources.length) return null;
  const list = document.createElement("div");
  list.className = "source-list";
  const cards = sources.map((source, index) => {
    const citation = `[${index + 1}]`;
    const score = Math.max(0, Math.min(100, Math.round(Number(source.score || 0) * 100)));
    const label = source.filename || "课程资料";
    const page = source.page ? ` · 第 ${source.page} 页` : "";
    const chip = document.createElement("span");
    chip.className = "source-chip";
    chip.tabIndex = -1;
    chip.title = `${citation} ${label}${page} · 相似度 ${score}%`;
    chip.innerHTML = `
      <i data-lucide="file-text"></i>
      <span>${citation} ${escapeHtml(label)}${escapeHtml(page)}</span>
      <span class="source-score">${score}%</span>
    `;
    list.appendChild(chip);
    return chip;
  });
  const returnButton = document.createElement("button");
  returnButton.type = "button";
  returnButton.className = "message-citation citation-return";
  returnButton.textContent = "返回引用处";
  returnButton.hidden = true;
  message.content.appendChild(list);
  message.content.appendChild(returnButton);
  refreshIcons();
  return { cards, returnButton };
}

/** 仅把能在本条消息内定位的引用变为按钮；其余回答保持纯文本。 */
function renderAnswerCitations(bubble, answer, sourceNav) {
  if (!sourceNav) {
    bubble.textContent = answer;
    return;
  }
  const { cards, returnButton } = sourceNav;
  // 流式回答重绘时，原引用按钮将被替换，不能留下指向旧节点的操作。
  const clearReturn = () => {
    returnButton.hidden = true;
    returnButton.onclick = null;
  };
  clearReturn();
  const nodes = [];
  let cursor = 0;
  for (const match of answer.matchAll(/\[([1-9]\d*)\]/g)) {
    const card = cards[Number(match[1]) - 1];
    if (!card) continue;
    nodes.push(document.createTextNode(answer.slice(cursor, match.index)));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "message-citation";
    button.textContent = match[0];
    button.setAttribute("aria-label", `查看引用 ${match[0]} 的来源`);
    button.addEventListener("click", () => {
      returnButton.hidden = false;
      returnButton.onclick = () => {
        button.focus({ preventScroll: true });
        button.scrollIntoView({ block: "nearest" });
        clearReturn();
      };
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    });
    nodes.push(button);
    cursor = match.index + match[0].length;
  }
  if (!nodes.length) {
    bubble.textContent = answer;
    return;
  }
  nodes.push(document.createTextNode(answer.slice(cursor)));
  bubble.replaceChildren(...nodes);
}

/** 渲染有用性评价控件，并为对应问答提交反馈。 */
function renderFeedback(message, qaId) {
  if (!qaId) return;
  const tools = document.createElement("div");
  tools.className = "message-tools";
  tools.innerHTML = `
    <button type="button" data-rating="1"><i data-lucide="thumbs-up"></i><span>有帮助</span></button>
    <button type="button" data-rating="-1"><i data-lucide="thumbs-down"></i><span>需改进</span></button>
  `;
  tools.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-rating]");
    if (!button) return;
    const rating = Number(button.dataset.rating);
    try {
      const response = await api("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qa_id: qaId, rating }),
      });
      if (!response.ok) throw await responseError(response, "反馈提交失败");
      tools.querySelectorAll("button").forEach((item) => {
        item.disabled = true;
        item.classList.toggle("selected", item === button);
      });
      showToast("感谢你的反馈");
    } catch (error) {
      showToast(error.message, "error");
    }
  });
  message.content.appendChild(tools);
  refreshIcons();
}

/** 本地复习笔记按登录账号和课程分开，不随会话重置。 */
function reviewStorageKey() {
  const account = state.user?.id;
  const course = state.currentCourseId;
  return account && course ? `yzh_review_v1:${account}:${course}` : null;
}

// Local calendar dates, not UTC timestamps: adding days must survive DST/year boundaries.
const REVIEW_INTERVALS = [1, 3, 7, 14, 30];

function reviewDate(offset = 0, now = new Date()) {
  const date = new Date(0);
  date.setUTCFullYear(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return date.toISOString().slice(0, 10);
}

function validReviewSchedule(schedule) {
  if (!schedule || !Number.isInteger(schedule.level) || schedule.level < 0 ||
      schedule.level >= REVIEW_INTERVALS.length || typeof schedule.due !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(schedule.due)) return false;
  const date = new Date(schedule.due + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === schedule.due;
}

function sameScheduledCard(a, b) {
  return a && a.id === b.id && a.question === b.question && a.answer === b.answer &&
    a.reference === b.reference && a.manual === b.manual &&
    JSON.stringify(a.sources) === JSON.stringify(b.sources) &&
    JSON.stringify(a.schedule) === JSON.stringify(b.schedule);
}

function readReviewNotes(key) {
  const notes = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(notes) || !notes.every((note) =>
    note && typeof note.id === "string" && typeof note.question === "string" &&
    typeof note.answer === "string" && Array.isArray(note.sources) &&
    note.sources.every((source) => source && typeof source.filename === "string") &&
    (note.schedule === undefined || validReviewSchedule(note.schedule)) &&
    (note.manual !== true || (note.sources.length === 0 && typeof note.reference === "string" &&
      note.question.trim() && note.question.length <= REVIEW_MANUAL_LIMITS.question &&
      note.answer.trim() && note.answer.length <= REVIEW_MANUAL_LIMITS.answer &&
      note.reference.length <= REVIEW_MANUAL_LIMITS.reference))
  )) throw new Error("Invalid review notebook");
  return notes;
}

function saveReviewNote(key, note) {
  if (!key || key !== reviewStorageKey()) return;
  try {
    const notes = readReviewNotes(key);
    if (notes.some((entry) => entry.id === note.id)) {
      showToast("这条回答已在复习笔记本");
      return;
    }
    localStorage.setItem(key, JSON.stringify([note, ...notes]));
    showToast("已收藏到当前课程的复习笔记本");
  } catch {
    showToast("无法在此浏览器保存笔记，请检查本地存储空间或权限", "error");
  }
}

function renderReviewSave(message, key, qaId, question, answer, sources) {
  if (!key || key !== reviewStorageKey() || !qaId || !answer.trim()) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost-button review-save";
  button.textContent = "收藏回答";
  const note = {
    id: String(qaId), question, answer,
    sources: sources.map((item) => ({
      filename: typeof item?.filename === "string" ? item.filename : "课程资料",
      page: Number.isInteger(item?.page) && item.page > 0 ? item.page : null,
    })),
  };
  button.addEventListener("click", () => saveReviewNote(key, note));
  message.content.appendChild(button);
}

const REVIEW_MANUAL_LIMITS = { question: 500, answer: 3000, reference: 500 };
let reviewPractice = null;
let reviewEditor = null;

function closeReviewNotebook() {
  reviewPractice = null;
  reviewEditor = null;
  const dialog = $("reviewDialog");
  if (dialog.open) dialog.close();
  $("reviewList").replaceChildren();
}

function isManualReview(note) {
  return note.manual === true;
}

function renderManualReviewReference(note) {
  const reference = document.createElement("p");
  reference.className = "review-manual-reference";
  reference.textContent = note.reference
    ? "自填参考（未核验）：" + note.reference
    : "自填参考答案，未附参考资料。";
  return reference;
}

function renderReviewSources(sources) {
  const refs = document.createElement("ol");
  refs.className = "review-sources";
  sources.forEach((source, index) => {
    const ref = document.createElement("li");
    const page = Number.isInteger(source.page) && source.page > 0 ? " · 第 " + source.page + " 页" : "";
    ref.textContent = "[" + (index + 1) + "] " + source.filename + page;
    refs.appendChild(ref);
  });
  return refs;
}

function reviewAction(label, className, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ghost-button " + className;
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function openReviewEditor(key, note = null) {
  if (key !== reviewStorageKey() || !$("reviewDialog").open || reviewEditor || reviewPractice) return;
  if (note && !isManualReview(note)) return;
  reviewPractice = null;
  const editor = { key, note };
  reviewEditor = editor;
  const list = $("reviewList");
  const status = $("reviewStatus");
  list.replaceChildren();
  status.textContent = note ? "编辑自建复习卡" : "新建复习卡";
  const form = document.createElement("form");
  form.className = "review-manual-form";
  const hint = document.createElement("p");
  hint.className = "review-local-note";
  hint.textContent = "填写自己的问题与参考答案，不调用 AI。自填参考不是系统核验的课程引用。";
  form.appendChild(hint);
  const field = (name, title, required) => {
    const label = document.createElement("label");
    label.textContent = title + " · 最多 " + REVIEW_MANUAL_LIMITS[name] + " 字符";
    const input = document.createElement("textarea");
    input.className = "review-manual-" + name;
    input.required = required;
    input.maxLength = REVIEW_MANUAL_LIMITS[name];
    input.rows = name === "answer" ? 4 : 2;
    input.value = note?.[name] ?? "";
    label.appendChild(input);
    form.appendChild(label);
    return input;
  };
  const question = field("question", "问题（必填）", true);
  const answer = field("answer", "自己的参考答案（必填）", true);
  const reference = field("reference", "自填参考资料、章节或页码（选填）", false);
  const isCurrent = () => reviewEditor === editor && key === reviewStorageKey() && $("reviewDialog").open;
  const actions = document.createElement("div");
  actions.className = "review-practice-actions";
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "primary-button review-manual-save";
  save.textContent = "保存复习卡";
  const cancel = reviewAction("取消", "review-manual-cancel", () => {
    if (!isCurrent()) return;
    renderReviewNotebook(key);
    list.querySelector(".review-manual-add")?.focus();
  });
  actions.append(save, cancel);
  form.appendChild(actions);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!isCurrent()) return;
    const values = { question: question.value.trim(), answer: answer.value.trim(), reference: reference.value.trim() };
    if (!values.question || !values.answer || Object.entries(values).some(([name, value]) =>
      value.length > REVIEW_MANUAL_LIMITS[name])) {
      status.textContent = "请填写问题和答案，并在字数限制内保存。";
      return;
    }
    try {
      const notes = readReviewNotes(key);
      if (note) {
        const index = notes.findIndex(entry => entry.id === note.id && isManualReview(entry));
        if (index < 0 || Object.keys(values).some(name => (notes[index][name] ?? "") !== (note[name] ?? ""))) {
          status.textContent = "这张卡已被移除或修改。请取消后重新打开，当前输入仍保留。";
          return;
        }
        notes[index] = { ...notes[index], ...values };
        if (notes[index].schedule && Object.keys(values).some(name => values[name] !== note[name])) {
          notes[index].schedule = { level: 0, due: reviewDate() };
        }
      } else {
        const prefix = "manual:" + Date.now() + ":";
        let index = 0;
        while (notes.some(entry => entry.id === prefix + index)) index += 1;
        notes.unshift({ id: prefix + index, ...values, sources: [], manual: true });
      }
      localStorage.setItem(key, JSON.stringify(notes));
      renderReviewNotebook(key);
      status.textContent = "已保存复习卡。 " + status.textContent;
      list.querySelector(".review-manual-add")?.focus();
    } catch {
      status.textContent = "无法保存复习卡，请检查浏览器本地存储空间或权限后重试；当前输入仍保留。";
    }
  });
  list.appendChild(form);
  question.focus();
}

function saveReviewPending(key, id, pending) {
  try {
    const notes = readReviewNotes(key);
    const note = notes.find(item => item.id === id);
    if (!note) return true; // Removed notes must never reappear.
    if ((note.pending === true) === pending) return true;
    if (pending) note.pending = true;
    else delete note.pending;
    localStorage.setItem(key, JSON.stringify(notes));
    return true;
  } catch {
    return false;
  }
}

function scheduleReviewCard(key, snapshot) {
  if (key !== reviewStorageKey() || !$("reviewDialog").open || reviewEditor || reviewPractice) return;
  try {
    const notes = readReviewNotes(key);
    const note = notes.find(entry => entry.id === snapshot.id);
    if (!sameScheduledCard(note, snapshot)) throw new Error("Changed card");
    if (note.schedule) delete note.schedule;
    else note.schedule = { level: 0, due: reviewDate() };
    localStorage.setItem(key, JSON.stringify(notes));
    renderReviewNotebook(key);
    $("reviewStatus").textContent = (note.schedule ? "已加入间隔复习。 " : "已退出间隔复习。 ") + $("reviewStatus").textContent;
  } catch {
    $("reviewStatus").textContent = "无法更新计划，请确认笔记未变更且浏览器存储可用，然后重试。";
  }
}

function startScheduledReview(key) {
  if (key !== reviewStorageKey() || !$("reviewDialog").open || reviewEditor || reviewPractice) return;
  try {
    const today = reviewDate();
    const due = reviewPracticeCards(readReviewNotes(key)).filter(note => note.schedule?.due <= today)
      .sort((a, b) => a.schedule.due.localeCompare(b.schedule.due));
    if (!due.length) {
      renderReviewNotebook(key);
      $("reviewStatus").textContent = "暂无到期题。";
      return;
    }
    startReviewPractice(key, due, false, true);
  } catch {
    $("reviewStatus").textContent = "无法读取复习计划，请检查浏览器存储后重试。";
  }
}

function saveScheduledResult(key, snapshot, missed) {
  if (key !== reviewStorageKey()) return false;
  try {
    const notes = readReviewNotes(key);
    const note = notes.find(entry => entry.id === snapshot.id);
    if (!sameScheduledCard(note, snapshot) || !note.schedule || note.schedule.due > reviewDate()) return false;
    const level = missed ? 0 : Math.min(note.schedule.level + 1, REVIEW_INTERVALS.length - 1);
    note.schedule = { level, due: reviewDate(missed ? 1 : REVIEW_INTERVALS[note.schedule.level]) };
    if (missed) note.pending = true;
    else delete note.pending;
    localStorage.setItem(key, JSON.stringify(notes));
    return true;
  } catch { return false; }
}

function startReviewPractice(key, cards, storageFailed = false, scheduled = false) {
  if (!cards.length || key !== reviewStorageKey() || !$("reviewDialog").open) return;
  reviewPractice = { key, cards, index: 0, missed: [], revealed: false, storageFailed, scheduled };
  renderReviewPractice(reviewPractice);
}

function renderReviewPractice(session) {
  const revision = (session.revision ?? 0) + 1;
  session.revision = revision;
  const list = $("reviewList");
  const status = $("reviewStatus");
  list.replaceChildren();
  const heading = document.createElement("h3");
  heading.tabIndex = -1;
  const actions = document.createElement("div");
  actions.className = "review-practice-actions";
  const addAction = (label, className, callback) => {
    const button = reviewAction(label, className, () => {
      if (reviewPractice !== session || session.key !== reviewStorageKey() || !$("reviewDialog").open ||
          session.revision !== revision) return;
      callback();
    });
    actions.appendChild(button);
    return button;
  };
  const card = document.createElement("article");
  card.className = "review-note";
  card.appendChild(heading);
  const note = session.cards[session.index];
  let focusTarget = heading;
  if (!note) {
    status.textContent = "本轮自测结束";
    heading.textContent = "记住 " + (session.cards.length - session.missed.length) + " 题，待复习 " + session.missed.length + " 题";
    const notice = document.createElement("p");
    notice.textContent = session.scheduled
      ? "已保存本轮自评和下次复习日期。到期后可从笔记本继续。"
      : "结果来自你的自评。标为待复习的题可下次继续练。";
    card.appendChild(notice);
    if (!session.scheduled && session.missed.length) addAction("只重练待复习题", "review-practice-repeat",
      () => startReviewPractice(session.key, session.missed, session.storageFailed));
  } else {
    status.textContent = (session.scheduled ? "到期复习：第 " : "闭卷自测：第 ") + (session.index + 1) + " / " + session.cards.length + " 题";
    heading.textContent = note.question;
    if (!session.revealed) {
      addAction("查看参考答案", "review-practice-reveal", () => {
        session.revealed = true;
        renderReviewPractice(session);
      });
    } else {
      const label = document.createElement("h4");
      label.textContent = isManualReview(note) ? "自己填写的参考答案（未核验）" :
        note.historical === true ? "历史参考答案与来源（未重新核验）" : "已收藏的参考答案与来源";
      label.tabIndex = -1;
      focusTarget = label;
      const answer = document.createElement("p");
      answer.className = "review-answer";
      answer.textContent = note.answer;
      card.append(label, answer, isManualReview(note) ? renderManualReviewReference(note) : renderReviewSources(note.sources));
      const advance = (missed) => {
        if (session.scheduled) {
          if (!saveScheduledResult(session.key, note, missed)) {
            status.textContent = "未保存此次自评。请重试；若卡片已变更，请返回笔记本重新开始。";
            return;
          }
        } else if (!saveReviewPending(session.key, note.id, missed)) session.storageFailed = true;
        if (missed) session.missed.push(note);
        session.index += 1;
        session.revealed = false;
        renderReviewPractice(session);
      };
      addAction("记住了", "review-practice-remember", () => advance(false));
      addAction("待复习", "review-practice-miss", () => advance(true));
    }
  }
  addAction("返回笔记本", "review-practice-back", () => {
    renderReviewNotebook(session.key);
    if (session.storageFailed) showToast("部分待复习标记没能保存，笔记本只显示已保存的状态。", "error");
    (list.querySelector(".review-practice-start") || $("closeReviewDialog")).focus();
  });
  if (session.storageFailed) {
    const warning = document.createElement("p");
    warning.setAttribute("role", "alert");
    warning.textContent = "部分待复习标记没能保存到浏览器；本轮仍可继续。";
    card.appendChild(warning);
  }
  list.append(card, actions);
  focusTarget.focus();
}

function reviewPracticeCards(notes) {
  return notes.filter(note => note.question.trim() && note.answer.trim() &&
    (isManualReview(note) || note.sources.some(source => source.filename.trim())));
}

function downloadPendingReview(key) {
  if (key !== reviewStorageKey() || !$("reviewDialog").open) return;
  let cards;
  try {
    cards = reviewPracticeCards(readReviewNotes(key)).filter(note => note.pending === true);
  } catch {
    $("reviewStatus").textContent = "无法读取待复习题，未生成文件。";
    return;
  }
  if (!cards.length) {
    renderReviewNotebook(key);
    $("reviewStatus").textContent = "暂无待复习题，未生成文件。";
    return;
  }

  const numbered = (note, index, field) => (index + 1) + ". " + note[field];
  const lines = [
    (currentCourse()?.name || $("currentCourseName").textContent) + " · 待复习题（" + cards.length + "）",
    "先做题，再对照文末的参考答案。收藏答案与来源为保存时的快照，自建卡为本人填写、未经核验。",
    "",
    "【题目】",
    cards.map((note, index) => numbered(note, index, "question")).join("\n\n"),
    "",
    "【参考答案与来源】",
    cards.map((note, index) => [
      numbered(note, index, "answer"),
      ...(isManualReview(note) ? ["自建卡（未核验）" + (note.reference ? " · 自填参考：" + note.reference : " · 无参考资料")] :
        note.historical === true ? ["历史回答与来源（未重新核验）"] : []),
      ...note.sources.map((source, ref) => {
        const page = Number.isInteger(source.page) && source.page > 0 ? " · 第 " + source.page + " 页" : " · 无页码";
        return "[" + (ref + 1) + "] " + source.filename + page;
      }),
    ].join("\n")).join("\n\n"),
  ];
  let anchor;
  let url;
  try {
    anchor = document.createElement("a");
    if (!("download" in anchor) || typeof URL.createObjectURL !== "function" ||
        typeof URL.revokeObjectURL !== "function") throw new Error("Download unavailable");
    url = URL.createObjectURL(new Blob(["\uFEFF", lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" }));
    anchor.href = url;
    anchor.download = "待复习题.txt";
    anchor.hidden = true;
    document.body.appendChild(anchor);
    anchor.click();
    $("reviewStatus").textContent = "已请求下载 " + cards.length + " 道待复习题，请查看浏览器下载记录。";
  } catch {
    $("reviewStatus").textContent = "无法开始下载，请检查浏览器下载设置后重试。";
  } finally {
    anchor?.remove();
    if (url) setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

function renderReviewNotebook(key) {
  reviewPractice = null;
  reviewEditor = null;
  const list = $("reviewList");
  list.replaceChildren();
  const status = $("reviewStatus");
  status.textContent = "";
  try {
    const notes = readReviewNotes(key);
    list.appendChild(reviewAction("新建复习卡", "review-manual-add", () => openReviewEditor(key)));
    if (!notes.length) {
      status.textContent = "还没有笔记。可以自建复习卡，或在一条完整回答下点击「收藏回答」。";
      return;
    }
    status.textContent = `${notes.length} 条笔记`;
    const eligible = reviewPracticeCards(notes);
    const practiceInfo = document.createElement("p");
    practiceInfo.className = "review-local-note";
    practiceInfo.textContent = eligible.length
      ? "可用带来源的收藏笔记和自建复习卡闭卷自测。答案不会重新生成。"
      : "还没有带来源的收藏笔记或自建复习卡可用于闭卷自测。";
    list.appendChild(practiceInfo);
    if (eligible.length) {
      list.appendChild(reviewAction("开始闭卷自测", "review-practice-start",
        () => startReviewPractice(key, eligible)));
    }
    if (eligible.length) {
      const pending = eligible.filter(note => note.pending === true);
      const pendingInfo = document.createElement("p");
      pendingInfo.className = "review-local-note";
      pendingInfo.textContent = pending.length
        ? "待复习题仅保存在当前浏览器。重练时标记「记住了」即可移出。"
        : "暂无待复习题。自测时可把想再练的题标为「待复习」。";
      list.appendChild(pendingInfo);
      if (pending.length) {
        const actions = document.createElement("div");
        actions.className = "review-practice-actions review-pending-actions";
        actions.append(
          reviewAction("练习待复习题（" + pending.length + "）", "review-practice-pending",
            () => startReviewPractice(key, pending)),
          reviewAction("下载待复习题（TXT）", "review-download-pending",
            () => downloadPendingReview(key)),
        );
        list.appendChild(actions);
      }
    }
    if (eligible.length) {
      const scheduled = eligible.filter(note => note.schedule);
      const due = scheduled.filter(note => note.schedule.due <= reviewDate());
      const info = document.createElement("p");
      info.className = "review-local-note review-schedule-info";
      info.textContent = "间隔复习（自评）：已加入 " + scheduled.length + " 题，到期 " + due.length +
        " 题。记住后按 1、3、7、14、30 天延长；待复习则明天重练。仅参与到期复习时更新日期。";
      list.appendChild(info);
      if (due.length) list.appendChild(reviewAction("开始到期复习（" + due.length + "）", "review-schedule-start",
        () => startScheduledReview(key)));
      else if (scheduled.length) {
        const next = document.createElement("p");
        next.className = "review-local-note";
        next.textContent = "暂无到期题，下次：" + scheduled.map(note => note.schedule.due).sort()[0];
        list.appendChild(next);
      }
    }
    for (const note of notes) {
      const item = document.createElement("article");
      item.className = "review-note";
      const title = document.createElement("h3");
      title.textContent = note.question;
      const answer = document.createElement("p");
      answer.className = "review-answer";
      answer.textContent = note.answer;
      item.appendChild(title);
      if (isManualReview(note)) {
        const badge = document.createElement("p");
        badge.className = "review-local-note";
        badge.textContent = "自建复习卡（未核验）";
        item.append(badge, answer, renderManualReviewReference(note), reviewAction("编辑复习卡", "review-manual-edit",
          () => openReviewEditor(key, note)));
      } else {
        if (note.historical === true) {
          const badge = document.createElement("p");
          badge.className = "review-local-note";
          badge.textContent = "历史回答与来源（未重新核验）";
          item.appendChild(badge);
        }
        item.appendChild(answer);
        if (note.sources.length) item.appendChild(renderReviewSources(note.sources));
      }
      if (eligible.includes(note)) {
        if (note.schedule) {
          const due = document.createElement("p");
          due.className = "review-local-note review-schedule-due";
          due.textContent = "下次间隔复习：" + note.schedule.due;
          item.appendChild(due);
        }
        item.appendChild(reviewAction(note.schedule ? "退出间隔复习" : "加入间隔复习",
          note.schedule ? "review-schedule-remove" : "review-schedule-add",
          () => scheduleReviewCard(key, note)));
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ghost-button review-remove";
      remove.textContent = "移除笔记";
      remove.addEventListener("click", () => {
        if (key !== reviewStorageKey() || !$("reviewDialog").open || reviewEditor || reviewPractice) return;
        try {
          const remaining = readReviewNotes(key).filter((entry) => entry.id !== note.id);
          if (remaining.length) localStorage.setItem(key, JSON.stringify(remaining));
          else localStorage.removeItem(key);
          renderReviewNotebook(key);
          $("closeReviewDialog").focus();
        } catch {
          status.textContent = "无法移除笔记，请检查浏览器的本地存储权限。";
        }
      });
      item.appendChild(remove);
      list.appendChild(item);
    }
  } catch {
    status.textContent = "无法读取此浏览器中的笔记，请检查本地存储权限。";
  }
}

function openReviewNotebook() {
  const key = reviewStorageKey();
  if (!key) {
    showToast("请先选择一门课程");
    return;
  }
  $("reviewCourseName").textContent = currentCourse()?.name || $("currentCourseName").textContent;
  renderReviewNotebook(key);
  const dialog = $("reviewDialog");
  if (!dialog.open) dialog.showModal();
}

/** 本人已保存问答记录：在当前账号和课程下分页只读查询。 */
let qaHistorySession = null;

function closeQaHistory() {
  closeStudentIssue();
  qaHistorySession?.controller?.abort();
  qaHistorySession = null;
  const dialog = $("qaHistoryDialog");
  if (dialog.open) dialog.close();
  $("qaHistoryList").replaceChildren();
  $("qaHistoryQuery").value = "";
  $("qaHistoryStatus").textContent = "";
  $("qaHistoryCourse").textContent = "";
  $("qaHistoryReviewStatus").textContent = "";
  $("qaHistoryStartReview").disabled = true;
  $("qaHistoryMore").classList.add("hidden");
  $("qaHistoryMore").disabled = true;
}

function historyContextCurrent(session) {
  return qaHistorySession === session && session.account === state.user?.id &&
    session.course === state.currentCourseId && $("qaHistoryDialog").open;
}

/** 历史答复是旧快照；按原始字符串 ID 保存，绝不重生成或重新核验。 */
function historyReviewCard(record) {
  return {
    id: record.id, question: record.question, answer: record.answer,
    sources: record.sources.map(source => ({filename: source.filename, page: source.page ?? null})),
    historical: true,
  };
}

function renderHistoryReviewSelection(session) {
  if (!historyContextCurrent(session)) return;
  const status = $("qaHistoryReviewStatus");
  const count = session.selected.size;
  $("qaHistoryStartReview").disabled = !count || Boolean(session.controller);
  const base = "已选 " + count + " 条";
  try {
    const saved = new Set(readReviewNotes(reviewStorageKey()).map(note => note.id));
    const existing = [...session.selected.keys()].filter(id => saved.has(id)).length;
    status.textContent = base + "（已收藏 " + existing + " 条）";
  } catch {
    status.textContent = base + "；暂时无法读取本地笔记，保存时可重试。";
  }
}

function startHistoryReview() {
  const session = qaHistorySession;
  if (!session || !historyContextCurrent(session) || session.controller || !session.selected.size ||
      $("reviewDialog").open) return;
  const key = reviewStorageKey();
  if (!key) return;
  const cards = [...session.selected.values()];
  try {
    const notes = readReviewNotes(key);
    const saved = new Set(notes.map(note => note.id));
    const missing = cards.filter(card => !saved.has(card.id));
    // 一次写入：失败时不切换视图，不清除选中项，也不覆盖已有卡片或待复习标记。
    if (missing.length) localStorage.setItem(key, JSON.stringify([...missing, ...notes]));
  } catch {
    $("qaHistoryReviewStatus").textContent = "无法保存到本地笔记，请检查存储空间或权限后重试；已选 " +
      cards.length + " 条仍保留，未开始复习。";
    return;
  }
  closeQaHistory();
  $("reviewCourseName").textContent = currentCourse()?.name || $("currentCourseName").textContent;
  $("reviewDialog").showModal();
  startReviewPractice(key, cards);
}

function renderQaHistoryItem(record, session) {
  const item = document.createElement("details");
  item.className = "review-note qa-history-note";
  const title = document.createElement("summary");
  title.textContent = record.question;
  const date = document.createElement("p");
  date.className = "review-local-note";
  const savedAt = new Date(record.created_at);
  date.textContent = "记录时间：" + (Number.isNaN(savedAt.getTime()) ? "未知" : savedAt.toLocaleString());
  const answer = document.createElement("p");
  answer.className = "review-answer";
  answer.textContent = record.answer;
  item.append(title, date, answer);
  if (record.sources.length) {
    const label = document.createElement("p");
    label.className = "review-local-note";
    label.textContent = "回答时记录的来源（未重新核验）";
    item.append(label, renderReviewSources(record.sources));
  } else {
    const notice = document.createElement("p");
    notice.className = "review-local-note";
    notice.textContent = "这条记录未保存可核对的引用来源。";
    item.appendChild(notice);
  }
  if (state.user?.role === "STUDENT" && !String(state.user.id).startsWith("demo-")) {
    const report = document.createElement("button");
    report.className = "secondary-button history-issue-btn";
    report.type = "button";
    report.textContent = "报告检索问题";
    const version = session.selectionVersion;
    report.addEventListener("click", () => {
      if (historyContextCurrent(session) && session.selectionVersion === version && !session.controller) {
        openStudentIssue(record, session);
      }
    });
    item.appendChild(report);
  }
  const row = document.createElement("div");
  row.className = "qa-history-row";
  const label = document.createElement("label");
  label.className = "qa-history-select";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "qa-history-review-checkbox";
  const note = historyReviewCard(record);
  const selectionVersion = session.selectionVersion;
  checkbox.disabled = !reviewPracticeCards([note]).length;
  checkbox.checked = session.selected.has(note.id);
  checkbox.setAttribute("aria-label", "选择复习：" + record.question);
  checkbox.addEventListener("change", () => {
    if (!historyContextCurrent(session) || session.selectionVersion !== selectionVersion || checkbox.disabled) return;
    if (checkbox.checked) session.selected.set(note.id, note);
    else session.selected.delete(note.id);
    renderHistoryReviewSelection(session);
  });
  label.appendChild(checkbox);
  const selectText = document.createElement("span");
  selectText.textContent = checkbox.disabled ? "无可用参考答案或来源" : "选入本轮复习";
  label.appendChild(selectText);
  row.append(label, item);
  return row;
}

async function loadQaHistory(session, more = false) {
  if (!historyContextCurrent(session) || (more && (session.controller || !session.next))) return;
  session.controller?.abort();
  const controller = new AbortController();
  session.controller = controller;
  const current = () => historyContextCurrent(session) && session.controller === controller;
  const status = $("qaHistoryStatus"), list = $("qaHistoryList"), moreBtn = $("qaHistoryMore");
  if (!more) {
    closeStudentIssue();
    session.next = null;
    session.count = 0;
    session.selected.clear();
    session.selectionVersion += 1;
    list.replaceChildren();
  }
  renderHistoryReviewSelection(session);
  moreBtn.classList.add("hidden");
  moreBtn.disabled = true;
  status.textContent = more ? "正在加载更多记录…" : "正在查询问答记录…";
  try {
    const response = await fetch(`/api/courses/${session.course}/qa-history/search`, {
      method: "POST",
      headers: authHeaders({"Content-Type": "application/json"}),
      body: JSON.stringify({query: session.query, before_id: more ? session.next : null}),
      signal: controller.signal,
    });
    if (!current()) return;
    if (response.status === 401) {
      logout(false);
      return;
    }
    if (response.status === 403 || response.status === 404) {
      session.next = null;
      session.count = 0;
      session.selected.clear();
      session.selectionVersion += 1;
      list.replaceChildren();
      throw new Error("当前账号无法查看本课程问答记录");
    }
    if (!response.ok) throw await responseError(response, "无法查询问答记录");
    const page = await response.json();
    if (!current()) return;
    if (!Array.isArray(page.items) || !page.items.every(record => record && typeof record.id === "string" && /^[1-9]\d*$/.test(record.id) &&
      typeof record.question === "string" &&
      typeof record.answer === "string" && Array.isArray(record.sources) &&
      record.sources.every(source => source && typeof source.filename === "string")) ||
      !(page.next_before_id === null || typeof page.next_before_id === "string")) {
      throw new Error("问答记录格式异常");
    }
    for (const record of page.items) list.appendChild(renderQaHistoryItem(record, session));
    session.count += page.items.length;
    session.next = page.next_before_id;
    if (session.count === 0) {
      status.textContent = session.query ? "没有符合该关键词的记录，可以换个关键词或清空再查询。"
        : "本课程暂无已保存的问答记录。";
    } else {
      status.textContent = "已加载 " + session.count + " 条记录（" + (session.query ? "按已提交的关键词查询" : "全部历史") +
        "）。" + (session.next ? "可继续查看更多。" : "已到末尾。");
    }
  } catch (error) {
    if (!current()) return;
    status.textContent = (more ? "无法加载更多：" : "无法查询记录：") + (error.message || "请稍后重试") +
      (more ? "。保留已有结果，可重试查看更多。" : "。保留查询条件，可再次查询。");
  } finally {
    if (current()) {
      session.controller = null;
      renderHistoryReviewSelection(session);
      moreBtn.classList.toggle("hidden", !session.next);
      moreBtn.disabled = !session.next;
    }
  }
}

function openQaHistory() {
  if (!state.user?.id || !state.currentCourseId) {
    showToast("请先选择一门课程");
    return;
  }
  if ($("qaHistoryDialog").open) return;
  const session = {account: state.user.id, course: state.currentCourseId, query: "", next: null, controller: null, selected: new Map(), selectionVersion: 0};
  qaHistorySession = session;
  $("qaHistoryCourse").textContent = currentCourse()?.name || $("currentCourseName").textContent;
  $("qaHistoryQuery").value = "";
  $("qaHistoryDialog").showModal();
  return loadQaHistory(session);
}

function submitQaHistory(event) {
  event.preventDefault();
  const session = qaHistorySession;
  if (!session || !historyContextCurrent(session)) return;
  const query = $("qaHistoryQuery").value.trim();
  if (query.length > 200) {
    $("qaHistoryStatus").textContent = "关键词最多 200 字符。";
    return;
  }
  session.query = query;
  return loadQaHistory(session);
}

/** 将一条完整事件流块解析为事件名和结构化数据。 */
function parseSseBlock(block) {
  // 事件块由事件名和数据行组成，以空行结束。
  let event = "message";
  const dataLines = [];
  block.split(/\r?\n/).forEach((line) => {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  });
  if (!dataLines.length) return null;
  try {
    return { event, data: JSON.parse(dataLines.join("\n")) };
  } catch {
    return null;
  }
}

/** 在回答中追加一条规划、工具或反思状态。 */
function addAgentStep(message, text, tone = "") {
  // 在当前回答内部渲染一行过程状态。
  if (!message.timeline || !text) return;
  message.timeline.classList.remove("hidden");
  const step = document.createElement("div");
  step.className = `agent-step ${tone}`;
  const label = document.createElement("span");
  label.textContent = text;
  step.appendChild(label);
  message.timeline.appendChild(step);
  scrollConversation();
}

/** 将内部工具名转换为用户可读名称。 */
function toolLabel(name) {
  const labels = {
    search_course_materials: "检索课程资料",
    list_course_documents: "查询资料元数据",
    get_session_memory: "读取会话记忆",
  };
  return labels[name] || name || "课程工具";
}

/** 提交问题、消费事件流并展示智能体过程。 */
async function sendQuestion(questionOverride = null, retryMessage = null) {
  // 每次请求使用独立中止控制器，切换会话时终止旧流，避免内容串入。
  const question = String(questionOverride ?? $("question").value).trim();
  if (!question || !state.currentCourseId || state.busy) return;

  const reviewKey = reviewStorageKey();
  state.busy = true;
  const controller = new AbortController();
  state.streamController = controller;
  $("sendBtn").disabled = true;
  // 只有最近失败的回答仍可原位重试；继续提问时不再改写更早的上下文。
  $("messageList").querySelector(".message-retry")?.remove();
  $("chatStatus").textContent = retryMessage ? "正在重新生成回答" : "Agent 正在理解问题";
  let assistantMessage = retryMessage;
  if (assistantMessage) {
    assistantMessage.wrapper.classList.add("streaming");
    assistantMessage.bubble.textContent = "";
    assistantMessage.timeline?.replaceChildren();
    assistantMessage.timeline?.classList.add("hidden");
  } else {
    $("question").value = "";
    resizeQuestionInput();
    addMessage("user", question);
    assistantMessage = addMessage("assistant", "");
  }
  let retryButton = null;
  let answer = "";
  let sourceNav = null;
  let reviewSources = [];
  let streamBuffer = "";
  let terminal = false;

  function failAnswer(message = "回答未能生成完整内容，请稍后重试。") {
    if (terminal || state.streamController !== controller) return;
    terminal = true;
    // 失败后清掉可能已经渲染的来源，不能把半截内容当成可引用的回答。
    renderSources(assistantMessage, []);
    assistantMessage.bubble.textContent = message;
    assistantMessage.wrapper.classList.remove("streaming");
    $("chatStatus").textContent = "回答未完成";
    retryButton = document.createElement("button");
    retryButton.type = "button";
    retryButton.className = "secondary-button message-retry";
    retryButton.textContent = "重试这个问题";
    retryButton.disabled = true;
    retryButton.addEventListener("click", () => sendQuestion(question, assistantMessage));
    assistantMessage.content.appendChild(retryButton);
  }

  try {
    const response = await api("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        course_id: state.currentCourseId,
        question,
        session_id: state.sessionId,
      }),
    });
    if (!response.ok) throw await responseError(response, "回答生成失败，请稍后重试");
    if (!response.body) throw new Error("浏览器未收到流式响应");

    // 网络分块可能包含半个事件块或多个完整事件块，因此需要增量解码。
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamBuffer += decoder.decode(value, { stream: true });
      let boundary = streamBuffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = streamBuffer.slice(0, boundary);
        streamBuffer = streamBuffer.slice(boundary + 2);
        if (block.trim()) {
          const payload = parseSseBlock(block);
          if (payload) handleStreamEvent(payload);
        }
        boundary = streamBuffer.indexOf("\n\n");
      }
    }
    // 未收到成功或失败终止事件的断流也不是完整回答。
    failAnswer();
  } catch (error) {
    if (error.name === "AbortError" || terminal || state.streamController !== controller) return;
    failAnswer();
    showToast(error.message, "error");
  } finally {
    if (state.streamController !== controller) return;
    state.streamController = null;
    assistantMessage.wrapper.classList.remove("streaming");
    if (!assistantMessage.bubble.textContent) {
      assistantMessage.bubble.textContent = "没有生成可用的回答，请换一种问法再试。";
    }
    state.busy = false;
    $("sendBtn").disabled = false;
    if (retryButton) retryButton.disabled = false;
    if (retryMessage && retryButton) retryButton.focus();
    else $("question").focus();
    scrollConversation();
  }

  /** 将一条已解析事件分发到对应界面更新逻辑。 */
  function handleStreamEvent({ event, data }) {
    if (terminal || state.streamController !== controller) return;
    if (event === "error" || (event === "done" && data.error)) {
      const detail = event === "error" ? data.message : data.error;
      failAnswer(typeof detail === "string" && detail.trim() ? detail : undefined);
      return;
    }
    // 过程事件说明智能体正在做什么，文本和来源事件组成最终回答。
    if (event === "meta") {
      state.sessionId = data.session_id || state.sessionId;
      return;
    }
    if (event === "plan") {
      if (data.source === "cache") {
        addAgentStep(assistantMessage, "命中课程热点缓存", "success");
        $("chatStatus").textContent = "命中热点缓存";
      } else {
        const retry = Number(data.retry || 0);
        const prefix = retry ? `第 ${retry} 次重试规划` : "任务规划完成";
        addAgentStep(assistantMessage, `${prefix}：${data.summary || "选择课程工具"}`, "active");
        $("chatStatus").textContent = retry ? "Agent 正在调整检索策略" : "Agent 正在调用工具";
      }
      return;
    }
    if (event === "tool_start") {
      addAgentStep(assistantMessage, `正在${toolLabel(data.tool)}`, "active");
      $("chatStatus").textContent = `正在${toolLabel(data.tool)}`;
      return;
    }
    if (event === "tool_result") {
      addAgentStep(
        assistantMessage,
        `${data.ok ? "完成" : "失败"}：${data.summary || toolLabel(data.tool)}`,
        data.ok ? "success" : "failed",
      );
      return;
    }
    if (event === "reflection") {
      if (data.sufficient) {
        addAgentStep(assistantMessage, `证据校验通过：${data.reason || "可以生成回答"}`, "success");
        $("chatStatus").textContent = "证据充分，正在生成回答";
      } else if (data.should_retry) {
        addAgentStep(
          assistantMessage,
          `证据不足，准备重试：${data.next_query || data.reason || ""}`,
          "retry",
        );
        $("chatStatus").textContent = "证据不足，Agent 正在重试";
      } else {
        addAgentStep(assistantMessage, `证据不足，执行兜底：${data.reason || ""}`, "failed");
        $("chatStatus").textContent = "证据不足，正在兜底";
      }
      return;
    }
    if (event === "token") {
      answer += data.content || "";
      renderAnswerCitations(assistantMessage.bubble, answer, sourceNav);
      scrollConversation();
      return;
    }
    if (event === "sources") {
      reviewSources = Array.isArray(data) ? data : [];
      sourceNav = renderSources(assistantMessage, data);
      renderAnswerCitations(assistantMessage.bubble, answer, sourceNav);
      scrollConversation();
      return;
    }
    if (event === "done") {
      terminal = true;
      renderFeedback(assistantMessage, data.qa_id);
      renderReviewSave(assistantMessage, reviewKey, data.qa_id, question, answer, reviewSources);
      assistantMessage.wrapper.classList.remove("streaming");
      const latency = Number(data.latency_ms || 0);
      const retries = Number(data.retry_count || 0);
      const retryLabel = retries ? ` · 重试 ${retries} 次` : "";
      $("chatStatus").textContent = `完成 · ${latency}ms${retryLabel}${data.cache_hit ? " · 命中缓存" : ""}`;
      return;
    }
  }
}

/** 根据当前内容调整多行输入框高度。 */
function resizeQuestionInput() {
  const textarea = $("question");
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(textarea.scrollHeight, 144)}px`;
}

/** 打开并重置创建课程弹窗。 */
function openCourseModal() {
  $("courseName").value = "";
  $("courseModal").showModal();
  window.setTimeout(() => $("courseName").focus(), 50);
}

/** 关闭创建课程弹窗。 */
function closeCourseModal() {
  $("courseModal").close();
}

/** 提交新课程名称并刷新课程导航。 */
async function createCourse(event) {
  event.preventDefault();
  const name = $("courseName").value.trim();
  if (!name) return;
  try {
    const response = await api("/api/courses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) throw await responseError(response, "课程创建失败");
    const course = await response.json();
    closeCourseModal();
    showToast(`课程「${name}」已创建`);
    await loadCourses(course.id);
  } catch (error) {
    showToast(error.message, "error");
  }
}

/** 绑定登录、导航、上传和问答所需的页面事件。 */
function bindEvents() {
  $("reviewNotebookBtn").addEventListener("click", openReviewNotebook);
  $("qaHistoryBtn").addEventListener("click", openQaHistory);
  $("closeQaHistory").addEventListener("click", closeQaHistory);
  $("qaHistoryDialog").addEventListener("close", () => {
    if (!$("qaHistoryDialog").open) closeQaHistory();
  });
  $("qaHistoryForm").addEventListener("submit", submitQaHistory);
  $("qaHistoryStartReview").addEventListener("click", startHistoryReview);
  $("qaHistoryMore").addEventListener("click", () => {
    if (qaHistorySession) return loadQaHistory(qaHistorySession, true);
  });
  $("closeReviewDialog").addEventListener("click", closeReviewNotebook);
  $("reviewDialog").addEventListener("close", () => {
    if (!$("reviewDialog").open) closeReviewNotebook();
  });
  $("loginForm").addEventListener("submit", login);
  $("togglePassword").addEventListener("click", () => {
    const password = $("password");
    const showing = password.type === "text";
    password.type = showing ? "password" : "text";
    $("togglePassword").setAttribute("aria-label", showing ? "显示密码" : "隐藏密码");
    $("togglePassword").innerHTML = `<i data-lucide="${showing ? "eye" : "eye-off"}"></i>`;
    refreshIcons();
  });

  document.querySelectorAll(".demo-account").forEach((button) => {
    button.addEventListener("click", () => {
      $("username").value = button.dataset.user;
      $("password").value = button.dataset.password;
      $("loginStatus").textContent = "";
    });
  });

  $("courseList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-course-id]");
    if (button) selectCourse(Number(button.dataset.courseId));
  });

  $("docList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-doc-action]");
    const item = event.target.closest("[data-document-id]");
    if (button && item) changeDocument(item.dataset.documentId, button.dataset.docAction);
  });

  $("courseCorrectionsBtn").addEventListener("click", openCorrections);
  $("closeCorrectionsBtn").addEventListener("click", closeCorrections);
  $("correctionsDialog").addEventListener("close", () => {
    if (!$("correctionsDialog").open) closeCorrections();
  });
  $("correctionTitle").addEventListener("input", updateCorrectionDraft);
  $("correctionBody").addEventListener("input", updateCorrectionDraft);
  $("correctionDraftForm").addEventListener("submit", previewCorrection);
  $("editCorrectionBtn").addEventListener("click", editCorrection);
  $("discardCorrectionBtn").addEventListener("click", discardCorrectionDraft);
  $("confirmCorrection").addEventListener("change", syncCorrectionControls);
  $("publishCorrectionBtn").addEventListener("click", publishCorrection);
  $("refreshCorrectionsBtn").addEventListener("click", () => {
    if (correctionSession) return loadCorrections(correctionSession);
  });
  $("moreCorrectionsBtn").addEventListener("click", () => {
    if (correctionSession) return loadCorrections(correctionSession, true);
  });
  $("coursePracticeBtn").addEventListener("click", openPractices);
  $("practiceRetryOpenBtn").addEventListener("click", openPracticeRetryQueue);
  $("practiceRetryBackBtn").addEventListener("click", backToPublishedPractices);
  $("practiceRetryRefreshBtn").addEventListener("click", () => {
    if (practiceSession) renderPracticeRetryQueue(practiceSession);
  });
  $("closePracticesBtn").addEventListener("click", closePractices);
  $("practicesDialog").addEventListener("close", () => {
    if (!$("practicesDialog").open) closePractices();
  });
  $("practiceTitle").addEventListener("input", updatePracticeDraft);
  $("practiceQuestion").addEventListener("input", updatePracticeDraft);
  $("practiceAnswer").addEventListener("input", updatePracticeDraft);
  $("practiceDraftForm").addEventListener("submit", previewPractice);
  $("editPracticeBtn").addEventListener("click", editPractice);
  $("discardPracticeBtn").addEventListener("click", discardPracticeDraft);
  $("confirmPractice").addEventListener("change", syncPracticeControls);
  $("publishPracticeBtn").addEventListener("click", publishPractice);
  $("refreshPracticesBtn").addEventListener("click", () => {
    if (practiceSession) return loadPractices(practiceSession);
  });
  $("morePracticesBtn").addEventListener("click", () => {
    if (practiceSession) return loadPractices(practiceSession, true);
  });
  $("closeStudentIssueBtn").addEventListener("click", closeStudentIssue);
  $("studentIssueDialog").addEventListener("close", () => {
    if (!$("studentIssueDialog").open) closeStudentIssue();
  });
  $("studentIssueRetry").addEventListener("click", () => {
    if (studentIssueSession) return loadStudentIssue(studentIssueSession);
  });
  $("studentIssueForm").addEventListener("submit", submitStudentIssue);
  for (const id of ["issueCategory", "issueDescription", "shareIssueQuestion", "shareIssueSource"]) {
    $(id).addEventListener("input", () => {
      $("confirmIssueShare").checked = false;
      updateIssuePreview();
    });
  }
  $("confirmIssueShare").addEventListener("change", updateIssuePreview);
  $("issueQueueBtn").addEventListener("click", openIssueQueue);
  $("closeIssueQueueBtn").addEventListener("click", closeIssueQueue);
  $("issueQueueDialog").addEventListener("close", () => {
    if (!$("issueQueueDialog").open) closeIssueQueue();
  });
  for (const [id, event] of [["issueQueueFilter", "change"], ["issueQueueRefresh", "click"]]) {
    $(id).addEventListener(event, () => {
      if (issueQueueSession) return loadIssueQueue(issueQueueSession);
    });
  }
  $("refreshCoursesBtn").addEventListener("click", () => loadCourses());
  $("courseRosterBtn").addEventListener("click", openCourseRoster);
  $("closeRosterBtn").addEventListener("click", closeCourseRoster);
  $("courseRosterDialog").addEventListener("close", () => {
    if (!$("courseRosterDialog").open) closeCourseRoster();
  });
  $("rosterForm").addEventListener("submit", submitRosterStudent);
  $("rosterRefreshBtn").addEventListener("click", () => {
    if (rosterSession) return loadRoster(rosterSession);
  });
  $("openCourseModal").addEventListener("click", openCourseModal);
  $("newCourseBtn").addEventListener("click", openCourseModal);
  $("closeCourseModal").addEventListener("click", closeCourseModal);
  $("cancelCourseModal").addEventListener("click", closeCourseModal);
  $("courseForm").addEventListener("submit", createCourse);
  $("courseModal").addEventListener("click", (event) => {
    if (event.target === $("courseModal")) closeCourseModal();
  });

  $("dropzone").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", () => chooseFile($("fileInput").files[0]));
  $("clearFile").addEventListener("click", clearSelectedFile);
  $("uploadBtn").addEventListener("click", uploadDocument);
  $("pdfPreviewBtn").addEventListener("click", checkSelectedPdf);
  $("retrievalForm").addEventListener("submit", runRetrievalPreview);
  $("indexedPageForm").addEventListener("submit", runIndexedPage);
  $("indexedPageNumber").addEventListener("input", indexedPageInputChanged);
  $("closeIndexedPage").addEventListener("click", closeIndexedPage);
  $("indexedPageDialog").addEventListener("close", () => {
    if (!$("indexedPageDialog").open) closeIndexedPage();
  });
  $("refreshDocs").addEventListener("click", loadDocuments);
  $("documentView").addEventListener("change", (event) => setDocumentView(event.target.value));

  ["dragenter", "dragover"].forEach((name) => {
    $("dropzone").addEventListener(name, (event) => {
      event.preventDefault();
      $("dropzone").classList.add("dragging");
    });
  });
  ["dragleave", "drop"].forEach((name) => {
    $("dropzone").addEventListener(name, (event) => {
      event.preventDefault();
      $("dropzone").classList.remove("dragging");
    });
  });
  $("dropzone").addEventListener("drop", (event) => chooseFile(event.dataTransfer.files[0]));

  $("newChatBtn").addEventListener("click", () => {
    resetConversation();
    showToast("已开始新对话");
  });
  $("sendBtn").addEventListener("click", () => sendQuestion());
  $("question").addEventListener("input", resizeQuestionInput);
  $("question").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendQuestion();
    }
  });
  document.querySelectorAll("[data-prompt]").forEach((button) => {
    button.addEventListener("click", () => sendQuestion(button.dataset.prompt));
  });

  $("logoutBtn").addEventListener("click", () => logout());
  $("sidebarOpen").addEventListener("click", () => document.body.classList.add("sidebar-open"));
  $("sidebarClose").addEventListener("click", () => document.body.classList.remove("sidebar-open"));
  $("mobileScrim").addEventListener("click", () => document.body.classList.remove("sidebar-open"));
  $("resourceToggle").addEventListener("click", () => document.body.classList.add("context-open"));
  $("contextClose").addEventListener("click", () => document.body.classList.remove("context-open"));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      document.body.classList.remove("sidebar-open", "context-open");
    }
  });
}

/** 根据当前标签页已有登录状态初始化页面。 */
async function init() {
  bindEvents();
  refreshIcons();
  if (state.token && state.user) {
    setLoggedInView();
    await loadCourses();
  } else {
    setLoggedOutView();
  }
}

init();
