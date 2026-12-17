const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const app = fs.readFileSync(process.env.APP_JS || path.join(__dirname, "../static/app.js"), "utf8");
const doc = (status, error_msg = null) => ({
  id: 17, filename: "讲义.pdf", file_type: "pdf", created_at: "2026-12-12T00:00:00Z",
  size: 2032, chunk_count: status === "SUCCESS" ? 8 : 0, status, error_msg,
});

function fixture(fetch) {
  const els = new Map(), timers = new Map(), notifications = [];
  let timerId = 0;
  const element = () => ({
    children: [],
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    set innerHTML(html) { this.html = html; this.children = []; },
    appendChild(child) { this.children.push(child); },
  });
  const $ = (id) => {
    if (!els.has(id)) els.set(id, element());
    return els.get(id);
  };
  const context = vm.createContext({
    fetch, Response, setTimeout: () => 0,
    clearTimeout: (id) => timers.delete(id),
    window: { setTimeout: (cb) => (timers.set(++timerId, cb), timerId) },
    sessionStorage: { getItem: () => null },
    document: {
      getElementById: $, querySelectorAll: () => [], createElement: element, addEventListener() {},
      body: element(),
    },
    recordToast: (message) => notifications.push(message),
  });
  vm.runInContext(app + `
    state.user = { role: "TEACHER" };
    state.currentCourseId = 1;
    showToast = recordToast;
  `, context);
  const run = (src) => vm.runInContext(src, context);
  return { run, timers, notifications, row: () => $("docList").children[0]?.html ?? "" };
}

test("a lost queue submission stays visible; retry polls the same document until success", async () => {
  let gets = 0, posts = 0;
  const states = [
    doc("FAILED", "原始内部错误"),
    doc("FAILED", "未能提交索引任务，可以重新索引"),
    doc("PENDING"), doc("PROCESSING"), doc("SUCCESS"),
  ];
  const f = fixture(async (url, opts) => {
    if (url === "/api/courses/1/documents") return Response.json([states[gets++]]);
    assert.equal(url, "/api/documents/17/reindex");
    assert.equal(opts.method, "POST");
    if (++posts === 1) return Response.json({ detail: "未能提交索引任务" }, { status: 503 });
    return Response.json(doc("PENDING"));
  });
  await f.run("loadDocuments()");
  assert.match(f.row(), /document-retry/);
  assert.doesNotMatch(f.row(), /原始内部错误/);
  const first = f.run('changeDocument("17", "reindex")');
  assert.match(f.row(), /disabled[^>]*>正在提交/);
  await f.run('changeDocument("17", "reindex")');
  await first;
  assert.equal(posts, 1);
  assert.match(f.row(), /索引任务暂未成功提交/);
  assert.match(f.row(), /document-retry/);
  assert.doesNotMatch(f.row(), /disabled/);
  await f.run('changeDocument("17", "reindex")');
  assert.match(f.row(), /待处理|排队/);
  assert.doesNotMatch(f.row(), /document-retry/);
  for (const status of [/索引中/, /已索引/]) {
    assert.equal(f.timers.size, 1);
    const [id, callback] = f.timers.entries().next().value;
    f.timers.delete(id);
    await callback();
    assert.match(f.row(), status);
  }
  assert.equal(gets, 5);
  assert.equal(posts, 2);
  assert.equal(f.timers.size, 0);
});

test("reindex finishing after a course switch cannot replace the current rows", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const f = fixture(async (url) => {
    if (url === "/api/courses/1/documents") return Response.json([doc("FAILED")]);
    if (url === "/api/documents/17/reindex") return pending;
    if (url === "/api/courses/2/documents") return Response.json([
      { ...doc("SUCCESS"), id: 23, filename: "另一门课程.pdf" },
    ]);
    assert.fail(url);
  });
  await f.run("loadDocuments()");
  const action = f.run('changeDocument("17", "reindex")');
  await f.run("state.currentCourseId = 2; loadDocuments()");
  release(Response.json(doc("PENDING")));
  await action;
  assert.match(f.row(), /另一门课程\.pdf/);
  assert.doesNotMatch(f.row(), /讲义\.pdf/);
  assert.equal(f.notifications.length, 0);
});

test("teacher sees PDF coverage, skipped original page ranges, and a replacement hint", async () => {
  let current = { ...doc("SUCCESS"), pdf_coverage: {total_pages:7, indexed_pages:3, skipped_ranges:[[2,2],[4,6]]} };
  const f = fixture(async () => Response.json([current]));
  await f.run("loadDocuments()");
  assert.match(f.row(), /3\/7 页已索引；第 2、4–6 页未提取到可索引文本/);
  assert.match(f.row(), /请上传可选中文字的 PDF/);
  current = {...current, pdf_coverage: {total_pages:3,indexed_pages:3,skipped_ranges:[]}};
  await f.run("loadDocuments()");
  assert.match(f.row(), /3\/3 页已索引/);
  assert.doesNotMatch(f.row(), /请上传可选中文字/);
  current = {...current, pdf_coverage: null};
  await f.run("loadDocuments()");
  assert.match(f.row(), /页码覆盖未知/);
  current = {...current, status:"PROCESSING"};
  await f.run("loadDocuments()");
  assert.doesNotMatch(f.row(), /页码覆盖未知|页已索引/);
  current = {...current, file_type:"md", status:"SUCCESS"};
  await f.run("loadDocuments()");
  assert.doesNotMatch(f.row(), /页码覆盖未知|页已索引/);
  current = doc("SUCCESS");
  await f.run('state.user={role:"STUDENT"}; loadDocuments()');
  assert.doesNotMatch(f.row(), /页码覆盖未知|页已索引/);
});
