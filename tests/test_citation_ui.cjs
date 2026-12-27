const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const app = fs.readFileSync(process.env.APP_JS || path.join(__dirname, "../static/app.js"), "utf8");

class Element {
  constructor(tag = "") {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.classList = { add() {}, remove() {} };
    this.style = {};
    this.events = {};
  }
  addEventListener(type, callback) { this.events[type] = callback; }
  click() { if (!this.hidden && !this.disabled) return this.events.click?.() ?? this.onclick?.(); }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = true; }
  setAttribute(name, value) { this[name] = value; }
  replaceChildren(...children) {
    this.text = "";
    this.children = children;
  }
  set textContent(value) {
    this.text = value;
    this.children = [];
  }
  get textContent() {
    return (this.text || "") + this.children.map((child) => child.textContent).join("");
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  appendChild(child) {
    child.parent = this;
    this.children.push(child);
  }
  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }
  querySelector(selector) {
    const className = selector.slice(1);
    for (const child of this.children) {
      if (child.className?.split(" ").includes(className)) return child;
      const match = child.querySelector?.(selector);
      if (match) return match;
    }
    return null;
  }
  set innerHTML(value) {
    this.html = value;
    if (this.tag !== "article") return;
    // Expose only the DOM elements the actual message template creates.
    const content = new Element("div");
    content.className = "message-content";
    for (const name of ["message-bubble", "agent-timeline"]) {
      if (!value.includes(name)) continue;
      const child = new Element("div");
      child.className = name;
      content.appendChild(child);
    }
    this.appendChild(content);
  }
}

const sources = [
  { filename: "课程讲义.pdf", page: 3, score: 0.96 },
  { filename: "课程讲义.pdf", page: 8, score: 0.88 },
  { filename: "练习册 & 附录.pdf", page: 3, score: 0.85 },
];

const encodeSse = (frames) => frames
  .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

function citedFrames(cacheHit) {
  return [
    ["meta", { session_id: "fixture", cache_hit: cacheHit }],
    ["plan", { source: cacheHit ? "cache" : "local" }],
    ["token", { content: "见讲义第八页。[" }],
    ["token", { content: "2] 第一处[1]，第二处[1]。[99] <b>原文</b>" }],
    ["sources", sources],
    ["done", { qa_id: 17, cache_hit: cacheHit, latency_ms: 5 }],
  ];
}

function makeChatFixture(...streams) {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const messages = getElementById("messageList").children;
  let requestCount = 0;
  const requests = [];
  const saved = new Map();
  const toasts = [];
  const context = vm.createContext({
    document: {
      body: new Element(),
      getElementById,
      createElement: (tag) => new Element(tag),
      createTextNode: (textContent) => ({ textContent }),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    sessionStorage: { getItem: () => null },
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    },
    recordToast: (message, type) => toasts.push({ message, type }),
    window: { requestAnimationFrame: (callback) => callback() },
    AbortController,
    TextDecoder,
    fetch: async (path, options) => {
      assert.equal(path, "/api/chat/stream");
      requests.push(JSON.parse(options.body));
      assert.ok(requestCount < streams.length);
      return new Response(encodeSse(streams[requestCount++]));
    },
  });
  vm.runInContext(app, context);
  vm.runInContext("state.currentCourseId = 1", context);
  return {
    ask: (question) => vm.runInContext(`sendQuestion(${JSON.stringify(question)})`, context),
    messages,
    getElementById,
    requests, saved, toasts,
    run: (code) => vm.runInContext(code, context),
    get requestCount() { return requestCount; },
  };
}

async function simulateAnswer(cacheHit) {
  const fixture = makeChatFixture(citedFrames(cacheHit), citedFrames(cacheHit));
  await fixture.ask("解释示例");
  await fixture.ask("再解释一次");
  assert.equal(fixture.requestCount, 2);
  const { messages: [, answer, , second], getElementById } = fixture;
  assert.equal(answer.querySelector(".message-bubble").textContent, "见讲义第八页。[2] 第一处[1]，第二处[1]。[99] <b>原文</b>");
  if (cacheHit) assert.match(getElementById("chatStatus").textContent, /命中缓存/);
  return { first: answer, second, chips: answer.querySelector(".source-list").children };
}

for (const cacheHit of [false, true]) {
  test(`answer citation numbers identify rendered source pages (cacheHit: ${cacheHit})`, async () => {
    const { first, second, chips } = await simulateAnswer(cacheHit);
    assert.equal(chips.length, 3);
    assert.match(chips[0].html, /\[1\] 课程讲义\.pdf · 第 3 页/);
    assert.match(chips[1].html, /\[2\] 课程讲义\.pdf · 第 8 页/);
    assert.match(chips[1].title, /^\[2\] 课程讲义\.pdf · 第 8 页 · 相似度 88%$/);
    assert.match(chips[2].html, /\[3\] 练习册 &amp; 附录\.pdf · 第 3 页/);
    const firstRef = first.querySelector(".message-citation");
    const secondRef = second.querySelector(".message-citation");
    assert.ok(firstRef, "a valid answer citation should be focusable and actionable");
    assert.equal(firstRef.tag, "button");
    assert.equal(firstRef.type, "button");
    assert.equal(firstRef.textContent, "[2]");
    assert.equal(first.querySelector(".message-bubble").children.filter((node) => node.tag === "button").length, 3);
    secondRef.click();
    const secondChip = second.querySelector(".source-list").children[1];
    assert.equal(chips[1].focused, undefined);
    assert.equal(secondChip.focused, true);
    assert.equal(secondChip.scrolled, true);
    assert.equal(secondChip.tabIndex, -1);
    firstRef.click();
    assert.equal(chips[1].focused, true);

    const back = first.querySelector(".citation-return");
    const otherBack = second.querySelector(".citation-return");
    assert.ok(back, "the source should offer a way back to the exact citation");
    assert.equal(back.type, "button");
    assert.equal(back.textContent, "返回引用处");

    const markers = first.querySelector(".message-bubble").children.filter((node) => node.textContent === "[1]");
    const otherMarkers = second.querySelector(".message-bubble").children.filter((node) => node.textContent === "[1]");
    assert.equal(markers.length, 2);
    markers[1].click();
    otherMarkers[0].click();
    assert.equal(back.hidden, false);
    assert.equal(otherBack.hidden, false);
    back.click();
    assert.equal(markers[0].focused, undefined);
    assert.equal(markers[1].focused, true);
    assert.equal(markers[1].scrolled, true);
    assert.equal(otherMarkers[0].focused, undefined);
    assert.equal(back.hidden, true);
    assert.equal(otherBack.hidden, false);
    otherBack.click();
    assert.equal(otherMarkers[0].focused, true);
  });
}

const partial = ["token", { content: "未完成的回答[1]" }];
const failedDone = ["done", { qa_id: 18, latency_ms: 5, error: "生成失败，请稍后重试" }];
for (const [label, frames] of [
  ["error followed by late content, sources and done", [
    partial, ["error", { message: "生成失败，请稍后重试" }],
    ["token", { content: "不应出现的补写" }], ["sources", sources], failedDone,
  ]],
  ["done.error after sources were already shown", [partial, ["sources", sources], failedDone]],
  ["stream closed without a completion event", [partial, ["sources", sources]]],
]) {
  test(label, async () => {
    const f = makeChatFixture(frames, citedFrames(false));
    await f.ask("解释第一题");
    const failed = f.messages[1];
    assert.equal(f.getElementById("chatStatus").textContent, "回答未完成");
    assert.match(failed.querySelector(".message-bubble").textContent, /请稍后重试/);
    assert.doesNotMatch(failed.querySelector(".message-bubble").textContent, /未完成的回答|不应出现/);
    for (const selector of [".source-list", ".citation-return", ".message-citation", ".message-tools"]) {
      assert.equal(failed.querySelector(selector), null, selector);
    }
    assert.equal(f.getElementById("sendBtn").disabled, false);
    await f.ask("解释第二题");
    assert.equal(f.requestCount, 2);
    assert.match(f.getElementById("chatStatus").textContent, /^完成/);
    assert.ok(f.messages[3].querySelector(".source-list"));
    assert.ok(f.messages[3].querySelector(".message-tools"));
    assert.match(failed.querySelector(".message-bubble").textContent, /请稍后重试/);
  });
}

test("an evidence-based refusal is a complete response, not a stream error", async () => {
  const refusal = "课程资料不足，无法确认。";
  const f = makeChatFixture([
    ["reflection", { sufficient: false, should_retry: false }],
    ["token", { content: refusal }],
    ["sources", []],
    ["done", { qa_id: 19, latency_ms: 5, error: null }],
  ]);
  await f.ask("课程外的问题");
  assert.equal(f.messages[1].querySelector(".message-bubble").textContent, refusal);
  assert.equal(f.messages[1].querySelector(".source-list"), null);
  assert.match(f.getElementById("chatStatus").textContent, /^完成/);
});

test("retry replaces the latest failed answer in place without erasing a draft", async () => {
  const failure = [
    ["meta", { session_id: "fixture" }],
    partial, ["error", { message: "生成失败，请稍后重试" }], failedDone,
  ];
  const f = makeChatFixture(failure, failure, citedFrames(true));
  await f.ask("请解释原问题");
  const failed = f.messages[1];
  const firstRetry = failed.querySelector(".message-retry");
  assert.ok(firstRetry, "a failed answer must offer one-click retry");
  assert.equal(firstRetry.type, "button");
  assert.equal(firstRetry.disabled, false);
  const draft = f.getElementById("question");
  draft.value = "下一问草稿";
  await firstRetry.click();
  assert.equal(f.messages.length, 2);
  const retryAgain = failed.querySelector(".message-retry");
  assert.ok(retryAgain);
  assert.notEqual(retryAgain, firstRetry);
  await retryAgain.click();
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.requests.map(({ question }) => question), ["请解释原问题", "请解释原问题", "请解释原问题"]);
  assert.deepEqual(f.requests.map(({ session_id }) => session_id), [null, "fixture", "fixture"]);
  assert.equal(draft.value, "下一问草稿");
  assert.equal(failed.querySelector(".message-retry"), null);
  assert.ok(failed.querySelector(".source-list"));
  assert.ok(failed.querySelector(".message-citation"));
  assert.match(f.getElementById("chatStatus").textContent, /完成.*命中缓存/);
});

test("moving on to a new question closes the previous retry action", async () => {
  const f = makeChatFixture([partial, failedDone], citedFrames(false));
  await f.ask("原问题");
  const failed = f.messages[1];
  assert.ok(failed.querySelector(".message-retry"));
  await f.ask("新问题");
  assert.equal(failed.querySelector(".message-retry"), null);
  assert.equal(f.messages.length, 4);
  assert.equal(f.requests[1].question, "新问题");
});

test("course notebook saves completed answers once and restores sources after reopening", async () => {
  const f = makeChatFixture(citedFrames(true));
  f.run('state.user={id:7}; showToast=recordToast;');
  await f.ask("复习例题");
  const save = f.messages[1].querySelector(".review-save");
  assert.ok(save, "completed response offers a save action");
  save.click();
  save.click();
  const [key, raw] = f.saved.entries().next().value;
  assert.equal(JSON.parse(raw).length, 1);
  assert.match(f.toasts.at(-1).message, /已在复习笔记本/);

  const reopened = makeChatFixture();
  reopened.saved.set(key, raw);
  reopened.run('state.user={id:7}; openReviewNotebook();');
  const status = reopened.getElementById("reviewStatus");
  const list = reopened.getElementById("reviewList");
  assert.match(status.textContent, /1 条/);
  assert.match(list.textContent, /复习例题/);
  assert.match(list.textContent, /\[2\] 课程讲义\.pdf · 第 8 页/);
  assert.match(list.textContent, /<b>原文<\/b>/);
  reopened.run('state.currentCourseId=2; openReviewNotebook();');
  assert.match(status.textContent, /还没有笔记/);
  reopened.run('state.currentCourseId=1; state.user={id:8}; openReviewNotebook();');
  assert.equal(list.querySelector(".review-note"), null);
  reopened.run('state.user={id:7}; openReviewNotebook();');
  list.querySelector(".review-remove").click();
  assert.match(status.textContent, /还没有笔记/);
  assert.equal(reopened.saved.size, 0);
});

test("a failed answer cannot be saved and local storage errors are shown", async () => {
  const f = makeChatFixture([partial, failedDone], citedFrames(false));
  f.run('state.user={id:7}; showToast=recordToast;');
  await f.ask("失败例题");
  assert.equal(f.messages[1].querySelector(".review-save"), null);
  await f.ask("再次提问");
  f.run('localStorage.setItem=()=>{throw new Error("Quota");}');
  f.messages[3].querySelector(".review-save").click();
  assert.equal(f.toasts.at(-1).type, "error");
  assert.match(f.toasts.at(-1).message, /无法.*保存笔记/);
  assert.equal(f.saved.size, 0);
});

test("closed-book practice hides reference until reveal, preserves cited pages, and repeats only missed cards", () => {
  const f = makeChatFixture();
  f.run('state.user={id:7};');
  const key = "yzh_review_v1:7:1";
  const raw = JSON.stringify([
    { id: "1", question: "什么是缓存？", answer: "缓存的参考答案", sources: [{ filename: "示例.pdf", page: 8 }] },
    { id: "2", question: "什么是索引？", answer: "索引的参考答案", sources: [{ filename: "讲义.pdf", page: 12 }] },
    { id: "3", question: "无来源笔记", answer: "未附来源", sources: [] },
  ]);
  f.saved.set(key, raw);
  f.run("openReviewNotebook();");
  const list = f.getElementById("reviewList");
  const status = f.getElementById("reviewStatus");
  list.querySelector(".review-practice-start").click();
  assert.match(status.textContent, /1 \/ 2/);
  assert.match(list.textContent, /什么是缓存/);
  assert.doesNotMatch(list.textContent, /缓存的参考答案|示例\.pdf|记住了/);
  const reveal = list.querySelector(".review-practice-reveal");
  reveal.click();
  assert.match(list.textContent, /\[1\] 示例\.pdf · 第 8 页/);
  list.querySelector(".review-practice-miss").click();
  reveal.click(); // stale button cannot reveal another card
  assert.match(status.textContent, /2 \/ 2/);
  assert.doesNotMatch(list.textContent, /索引的参考答案/);
  list.querySelector(".review-practice-reveal").click();
  assert.match(list.textContent, /讲义\.pdf · 第 12 页/);
  list.querySelector(".review-practice-remember").click();
  assert.match(list.textContent, /记住 1 题，待复习 1 题/);
  list.querySelector(".review-practice-repeat").click();
  assert.match(status.textContent, /1 \/ 1/);
  assert.match(list.textContent, /什么是缓存/);
  assert.doesNotMatch(list.textContent, /缓存的参考答案|什么是索引/);
  assert.equal(f.requestCount, 0);
  assert.equal(JSON.parse(f.saved.get(key))[0].pending, true);
});

test("closed-book practice does not carry cards across courses or accounts; empty or unreadable data cannot start", () => {
  const f = makeChatFixture();
  f.run('state.user={id:7};');
  const key = "yzh_review_v1:7:1";
  f.saved.set(key, JSON.stringify([
    { id: "1", question: "第一个账号的题目", answer: "答案", sources: [{filename:"讲义.pdf",page:8}] },
  ]));
  f.run("openReviewNotebook();");
  const list = f.getElementById("reviewList");
  const status = f.getElementById("reviewStatus");
  list.querySelector(".review-practice-start").click();
  const stale = list.querySelector(".review-practice-reveal");
  f.run("closeReviewNotebook(); state.currentCourseId=2; openReviewNotebook();");
  stale.click();
  assert.equal(list.querySelector(".review-practice-start"), null);
  assert.match(status.textContent, /还没有笔记/);
  f.run("closeReviewNotebook(); state.currentCourseId=1; state.user={id:8}; openReviewNotebook();");
  assert.doesNotMatch(list.textContent, /第一个账号/);
  f.saved.set("yzh_review_v1:8:1", "invalid");
  f.run("openReviewNotebook();");
  assert.match(status.textContent, /无法读取/);
  assert.equal(list.querySelector(".review-practice-start"), null);
});

test("pending practice survives reload, is isolated, and remembered or deleted cards leave the queue", () => {
  const key = "yzh_review_v1:7:1";
  const first = {id:"1",question:"题目一",answer:"答案一",sources:[{filename:"讲义.pdf",page:8}]};
  const second = {...first,id:"2",question:"题目二"};
  const a = makeChatFixture();
  a.saved.set(key, JSON.stringify([first,second]));
  a.run("state.user={id:7}; openReviewNotebook();");
  const list = a.getElementById("reviewList");
  for (const action of ["start","reveal","miss"]) list.querySelector(".review-practice-"+action).click();
  a.run("closeReviewNotebook();");
  const b = makeChatFixture();
  b.saved.set(key,a.saved.get(key));
  b.run("state.user={id:8}; openReviewNotebook();");
  const restored = b.getElementById("reviewList");
  assert.equal(restored.querySelector(".review-practice-pending"),null);
  b.run("state.user={id:7}; state.currentCourseId=2; openReviewNotebook();");
  assert.equal(restored.querySelector(".review-practice-pending"),null);
  b.run("state.currentCourseId=1; openReviewNotebook();");
  const pending = restored.querySelector(".review-practice-pending");
  assert.match(pending.textContent,/（1）/);
  pending.click();
  assert.match(restored.textContent,/题目一/);
  assert.doesNotMatch(restored.textContent,/题目二|答案一/);
  restored.querySelector(".review-practice-reveal").click();
  assert.match(restored.textContent,/第 8 页/);
  restored.querySelector(".review-practice-remember").click();
  restored.querySelector(".review-practice-back").click();
  assert.equal(restored.querySelector(".review-practice-pending"),null);
  b.saved.set(key,JSON.stringify([{...first,pending:true},second]));
  b.run("openReviewNotebook();");
  restored.querySelector(".review-remove").click();
  assert.equal(restored.querySelector(".review-practice-pending"),null);
  assert.deepEqual(JSON.parse(b.saved.get(key)),[second]);
});

test("pending queue write failure does not lose immediate practice or claim persistence", () => {
  const a=makeChatFixture();
  const key="yzh_review_v1:7:1";
  a.saved.set(key,JSON.stringify([{id:"1",question:"题目",answer:"答案",sources:[{filename:"示例.pdf"}]}]));
  a.run('state.user={id:7}; showToast=recordToast; localStorage.setItem=()=>{throw Error("quota");}; openReviewNotebook();');
  const list=a.getElementById("reviewList");
  for(const action of ["start","reveal","miss"]) list.querySelector(".review-practice-"+action).click();
  assert.match(list.textContent,/没能保存/);
  assert.ok(list.querySelector(".review-practice-repeat"));
  assert.equal(JSON.parse(a.saved.get(key))[0].pending,undefined);
  list.querySelector(".review-practice-back").click();
  assert.equal(list.querySelector(".review-practice-pending"),null);
  assert.match(a.toasts.at(-1).message,/没能保存/);
});

function pendingDownloadFixture() {
  const f = makeChatFixture();
  const key = "yzh_review_v1:7:1";
  const cards = [
    { id: "1", pending: true, question: "缓存题", answer: "缓存答案 [1] <原文>", sources: [{ filename: "讲义.pdf", page: 8 }] },
    { id: "2", pending: true, question: "索引题", answer: "索引答案", sources: [{ filename: "概念.md", page: null }] },
    { id: "3", question: "不在清单的题", answer: "无关答案", sources: [{ filename: "其他.pdf", page: 2 }] },
  ];
  f.saved.set(key, JSON.stringify(cards));
  f.run(`state.user={id:7}; state.courses=[{id:1,name:"数据库课"}];
    const downloads=[], revoked=[], timers=[];
    globalThis.Blob = class { constructor(parts, options) { Object.assign(this, {parts, options}); } };
    globalThis.URL = {
      createObjectURL(blob) { downloads.push({blob}); return "blob:test"; },
      revokeObjectURL(url) { revoked.push(url); }
    };
    globalThis.setTimeout = callback => timers.push(callback);
    const create = document.createElement;
    document.createElement = tag => {
      const element = create(tag);
      if (tag === "a") {
        element.download = "";
        element.click = () => Object.assign(downloads.at(-1), {file:element.download, href:element.href});
      }
      return element;
    };
    openReviewNotebook();`);
  return { f, key, cards, button: f.getElementById("reviewList").querySelector(".review-download-pending"),
    status: f.getElementById("reviewStatus") };
}

test("offline review contains only pending questions followed by their saved answers and citations", () => {
  const {f, key, cards, button, status} = pendingDownloadFixture();
  button.click();
  const {blob, file, href} = f.run("downloads[0]");
  const sheet = blob.parts.join("");
  assert.equal(sheet.charCodeAt(0), 0xFEFF);
  assert.equal(blob.options.type, "text/plain;charset=utf-8");
  assert.equal(file, "待复习题.txt");
  assert.equal(href, "blob:test");
  assert.match(sheet, /数据库课 · 待复习题（2）/);
  assert.match(sheet, /【题目】\n1\. 缓存题\n\n2\. 索引题\n\n【参考答案与来源】/);
  assert.match(sheet, /1\. 缓存答案 \[1\] <原文>\n\[1\] 讲义\.pdf · 第 8 页/);
  assert.match(sheet, /概念\.md · 无页码/);
  assert.doesNotMatch(sheet, /不在清单|无关答案|其他\.pdf/);
  assert.equal(f.saved.get(key), JSON.stringify(cards));
  assert.equal(f.requestCount, 0);
  assert.match(status.textContent, /已请求下载 2 道/);
  assert.equal(f.run("document.body.children.length"), 0);
  assert.equal(f.run("revoked.length"), 0);
  assert.equal(f.run("timers[0](); revoked[0]"), "blob:test");
});

test("offline download ignores stale account, course or closed dialog and rechecks the current pending list", () => {
  const {f, key, cards, button, status} = pendingDownloadFixture();
  f.run("state.user={id:8};");
  button.click();
  f.run("state.user={id:7}; state.currentCourseId=2;");
  button.click();
  f.run("state.currentCourseId=1; closeReviewNotebook();");
  button.click();
  assert.equal(f.run("downloads.length"), 0);
  f.run("openReviewNotebook();");
  f.saved.set(key, JSON.stringify(cards.map(note => ({...note, pending:false}))));
  f.getElementById("reviewList").querySelector(".review-download-pending").click();
  assert.match(status.textContent, /暂无待复习题/);
  assert.equal(f.run("downloads.length"), 0);
  assert.equal(f.getElementById("reviewList").querySelector(".review-download-pending"), null);
});

test("offline download reports storage and browser failures without claiming success", () => {
  const {f, key, cards, button, status} = pendingDownloadFixture();
  f.saved.set(key, "invalid");
  button.click();
  assert.match(status.textContent, /无法读取待复习题/);
  f.saved.set(key, JSON.stringify(cards));
  f.run('URL.createObjectURL = () => { throw Error("blocked"); };');
  button.click();
  assert.match(status.textContent, /无法开始下载/);
  assert.equal(f.run("downloads.length"), 0);
  assert.equal(f.run("document.body.children.length"), 0);
});

test("manual review cards can be created, edited, practiced and removed without an AI answer", () => {
  const f = makeChatFixture();
  const key = "yzh_review_v1:7:1";
  f.run("state.user={id:7}; openReviewNotebook();");
  const list = f.getElementById("reviewList");
  const status = f.getElementById("reviewStatus");
  const field = name => list.querySelector(".review-manual-" + name);
  const submit = () => field("form").events.submit({preventDefault(){}});
  assert.match(status.textContent, /还没有笔记/);
  field("add").click();
  field("question").value = "  ";
  field("answer").value = "自己的答案 <b>原文</b>";
  submit();
  assert.match(status.textContent, /请填写/);
  assert.equal(f.saved.size, 0);
  field("question").value = "章节题";
  field("reference").value = "第 2 章第 8 页";
  f.run('const goodSet=localStorage.setItem; localStorage.setItem=()=>{throw Error("quota")};');
  submit();
  assert.match(status.textContent, /无法保存/);
  assert.equal(field("reference").value, "第 2 章第 8 页");
  f.run("localStorage.setItem=goodSet;");
  submit();
  const card = JSON.parse(f.saved.get(key))[0];
  assert.equal(card.manual, true);
  assert.equal(card.question, "章节题");
  assert.deepEqual(card.sources, []);
  assert.match(list.textContent, /自建复习卡（未核验）/);
  assert.match(list.textContent, /自填参考（未核验）：第 2 章第 8 页/);
  field("edit").click();
  field("answer").value = "修正答案";
  submit();
  assert.equal(JSON.parse(f.saved.get(key))[0].id, card.id);
  assert.equal(JSON.parse(f.saved.get(key))[0].answer, "修正答案");
  list.querySelector(".review-practice-start").click();
  assert.doesNotMatch(list.textContent, /修正答案|第 2 章/);
  list.querySelector(".review-practice-reveal").click();
  assert.match(list.textContent, /自己填写的参考答案（未核验）/);
  assert.match(list.textContent, /修正答案/);
  list.querySelector(".review-practice-miss").click();
  assert.equal(JSON.parse(f.saved.get(key))[0].pending, true);
  f.run("closeReviewNotebook(); state.currentCourseId=2; openReviewNotebook();");
  assert.equal(list.querySelector(".review-note"), null);
  f.run("closeReviewNotebook(); state.currentCourseId=1; state.user={id:8}; openReviewNotebook();");
  assert.equal(list.querySelector(".review-note"), null);
  f.run("closeReviewNotebook(); state.user={id:7}; openReviewNotebook();");
  list.querySelector(".review-practice-pending").click();
  list.querySelector(".review-practice-reveal").click();
  list.querySelector(".review-practice-remember").click();
  list.querySelector(".review-practice-back").click();
  assert.equal(JSON.parse(f.saved.get(key))[0].pending, undefined);
  list.querySelector(".review-remove").click();
  assert.equal(f.saved.has(key), false);
  assert.equal(f.requestCount, 0);
});

test("stale editor, cancel, corrupt storage and simultaneous edit cannot overwrite other review cards", () => {
  const f = makeChatFixture();
  const key = "yzh_review_v1:7:1";
  const manual = {id:"manual:1",manual:true,question:"原题",answer:"原答案",reference:"",sources:[]};
  const cited = {id:"99",question:"收藏题",answer:"收藏答案",sources:[{filename:"讲义.pdf",page:3}]};
  f.saved.set(key,JSON.stringify([manual,cited]));
  f.run("state.user={id:7}; openReviewNotebook();");
  const list=f.getElementById("reviewList");
  const field=name=>list.querySelector(".review-manual-"+name);
  field("edit").click();
  field("answer").value="本地草稿";
  f.saved.set(key,JSON.stringify([{...manual,answer:"另一页已更新"},cited]));
  field("form").events.submit({preventDefault(){}});
  assert.match(f.getElementById("reviewStatus").textContent,/已被移除或修改/);
  assert.equal(field("answer").value,"本地草稿");
  field("cancel").click();
  assert.match(list.textContent,/另一页已更新/);
  assert.match(list.textContent,/收藏答案/);
  field("add").click();
  field("question").value="未保存";
  field("answer").value="草稿";
  const oldSubmit=field("form").events.submit;
  f.run("closeReviewNotebook(); state.currentCourseId=2; openReviewNotebook();");
  oldSubmit({preventDefault(){}});
  assert.equal(f.saved.has("yzh_review_v1:7:2"), false);
  assert.equal(JSON.parse(f.saved.get(key)).length,2);
  f.run("closeReviewNotebook(); state.currentCourseId=1; openReviewNotebook();");
  field("add").click();
  field("question").value="另一题";
  field("answer").value="另一答案";
  f.saved.set(key,"invalid");
  field("form").events.submit({preventDefault(){}});
  assert.equal(f.saved.get(key),"invalid");
  assert.match(f.getElementById("reviewStatus").textContent,/无法保存/);
  assert.equal(field("question").value,"另一题");
});

test("manual pending sheet clearly distinguishes personal reference from verified citations", () => {
  const {f,key,cards,button}=pendingDownloadFixture();
  f.saved.set(key,JSON.stringify([...cards,{id:"manual:1",manual:true,pending:true,question:"自建题",
    answer:"自填答案",reference:"课本第 8 页",sources:[]}]));
  button.click();
  const text=f.run("downloads[0].blob.parts.join('')");
  assert.match(text,/待复习题（3）/);
  assert.match(text,/3\. 自填答案\n自建卡（未核验） · 自填参考：课本第 8 页/);
  assert.match(text,/讲义\.pdf · 第 8 页/);
});

test("opt-in interval review filters due cards, persists next dates, and leaves other practice unchanged", () => {
  const f = makeChatFixture();
  const key = "yzh_review_v1:7:1";
  const card = (id, question) => ({id, question, answer: "答案" + id, sources: [{filename:"讲义.pdf",page:3}]});
  const future = {...card("2","未来题"), schedule:{level:2,due:"2027-01-04"}};
  const plain = card("3","未加入题");
  f.saved.set(key, JSON.stringify([card("1","到期题"),future,plain]));
  f.run(`state.user={id:7}; let fixedDate=new Date(2026,11,31,23,30);
    const realReviewDate=reviewDate; reviewDate=(offset=0)=>realReviewDate(offset,fixedDate);
    openReviewNotebook();`);
  const list=f.getElementById("reviewList");
  const click=cls=>list.querySelector("."+cls).click();
  const stored=()=>JSON.parse(f.saved.get(key));
  assert.equal(list.querySelector(".review-schedule-start"),null);
  click("review-schedule-add");
  assert.deepEqual(stored()[0].schedule,{level:0,due:"2026-12-31"});
  click("review-schedule-start");
  assert.match(list.textContent,/到期题/);
  assert.doesNotMatch(list.textContent,/未来题|未加入题|答案1/);
  click("review-practice-reveal");
  assert.match(list.textContent,/第 3 页/);
  click("review-practice-remember");
  assert.deepEqual(stored()[0].schedule,{level:1,due:"2027-01-01"});
  assert.deepEqual(stored()[1],future);
  assert.deepEqual(stored()[2],plain);
  click("review-practice-back");
  assert.equal(list.querySelector(".review-schedule-start"),null);
  click("review-practice-start");
  click("review-practice-reveal");
  click("review-practice-miss");
  assert.deepEqual(stored()[0].schedule,{level:1,due:"2027-01-01"});
  f.run("closeReviewNotebook(); fixedDate=new Date(2027,0,1); openReviewNotebook();");
  click("review-schedule-start"); click("review-practice-reveal"); click("review-practice-remember");
  assert.deepEqual(stored()[0].schedule,{level:2,due:"2027-01-04"});
  assert.equal(stored()[0].pending,undefined);
  click("review-practice-back");
  f.run("closeReviewNotebook(); state.user={id:8}; openReviewNotebook();");
  assert.equal(list.querySelector(".review-schedule-start"),null);
  f.run("closeReviewNotebook(); state.user={id:7}; state.currentCourseId=2; openReviewNotebook();");
  assert.equal(list.querySelector(".review-note"),null);
  f.run("closeReviewNotebook(); state.currentCourseId=1; fixedDate=new Date(2027,0,4); openReviewNotebook();");
  click("review-schedule-start"); click("review-practice-reveal"); click("review-practice-miss");
  assert.deepEqual(stored()[0].schedule,{level:0,due:"2027-01-05"});
  assert.equal(stored()[0].pending,true);
  click("review-practice-back"); click("review-schedule-remove");
  assert.equal(stored()[0].schedule,undefined);
  assert.equal(stored()[0].pending,true);
  assert.equal(f.requestCount,0);
});

test("interval review preserves revealed card and permits retry on storage failure, rejects changed cards", () => {
  const f=makeChatFixture(), key="yzh_review_v1:7:1";
  const note={id:"1",question:"原问题",answer:"原答案",sources:[{filename:"课件.pdf"}]};
  f.saved.set(key,JSON.stringify([note]));
  f.run("state.user={id:7}; const originalSet=localStorage.setItem; openReviewNotebook();");
  const list=f.getElementById("reviewList"), status=f.getElementById("reviewStatus");
  const click=cls=>list.querySelector("."+cls).click();
  f.run('localStorage.setItem=()=>{throw Error("quota")};');
  click("review-schedule-add");
  assert.match(status.textContent,/无法更新/);
  assert.deepEqual(JSON.parse(f.saved.get(key)),[note]);
  f.run("localStorage.setItem=originalSet;");
  click("review-schedule-add"); click("review-schedule-start"); click("review-practice-reveal");
  const before=f.saved.get(key);
  f.run('localStorage.setItem=()=>{throw Error("quota")};');
  click("review-practice-remember");
  assert.match(status.textContent,/未保存/);
  assert.match(list.textContent,/原答案/);
  assert.equal(f.saved.get(key),before);
  f.run("localStorage.setItem=originalSet;");
  const changed={...JSON.parse(before)[0],question:"另一页改了问题"};
  f.saved.set(key,JSON.stringify([changed]));
  click("review-practice-remember");
  assert.match(status.textContent,/未保存/);
  assert.deepEqual(JSON.parse(f.saved.get(key)),[changed]);
  click("review-practice-back"); click("review-schedule-start"); click("review-practice-reveal");
  click("review-practice-remember");
  assert.equal(JSON.parse(f.saved.get(key))[0].schedule.level,1);
  assert.match(status.textContent,/本轮自测结束/);
});

test("interval date validation handles leap days and edits to an enrolled manual card reset it to today", () => {
  const f=makeChatFixture(),key="yzh_review_v1:7:1";
  const manual={id:"manual:1",manual:true,question:"题目",answer:"答案",reference:"",sources:[],
    schedule:{level:4,due:"2027-03-01"}};
  f.saved.set(key,JSON.stringify([manual]));
  f.run(`state.user={id:7}; const dateFn=reviewDate; reviewDate=(n=0)=>dateFn(n,new Date(2027,1,28));
    openReviewNotebook();`);
  assert.equal(f.run("dateFn(1,new Date(2028,1,28,23,59))"),"2028-02-29");
  assert.equal(f.run('validReviewSchedule({level:0,due:"2027-02-29"})'),false);
  assert.equal(f.run('validReviewSchedule({level:5,due:"2028-02-29"})'),false);
  const list=f.getElementById("reviewList");
  list.querySelector(".review-manual-edit").click();
  list.querySelector(".review-manual-answer").value="改好的参考答案";
  list.querySelector(".review-manual-form").events.submit({preventDefault(){}});
  assert.deepEqual(JSON.parse(f.saved.get(key))[0].schedule,{level:0,due:"2027-02-28"});
  assert.ok(list.querySelector(".review-schedule-start"));
  list.querySelector(".review-remove").click();
  assert.equal(f.saved.has(key),false);
  assert.equal(list.querySelector(".review-schedule-start"),null);
});
