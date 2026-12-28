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

function fixture(fetch, saved = new Map()) {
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
    replaceChildren(...children) { this.children = children; },
  });
  const $ = (id) => {
    if (!els.has(id)) els.set(id, element());
    return els.get(id);
  };
  const context = vm.createContext({
    fetch, Response, FormData, AbortController, setTimeout: () => 0,
    clearTimeout: (id) => timers.delete(id),
    window: { setTimeout: (cb) => (timers.set(++timerId, cb), timerId) },
    sessionStorage: { getItem: () => null },
    localStorage: {getItem: key => saved.get(key) ?? null, setItem: (key,value) => saved.set(key,value), removeItem: key => saved.delete(key)},
    document: {
      getElementById: $, querySelectorAll: () => [], createElement: element, addEventListener() {},
      body: element(),
    },
    recordToast: (message) => notifications.push(message),
  });
  vm.runInContext(app + `
    state.user = { role: "TEACHER", id: 7 };
    state.courses = [{id: 1, owner_id: 7}, {id: 2, owner_id: 7}];
    state.currentCourseId = 1;
    showToast = recordToast;
  `, context);
  const run = (src) => vm.runInContext(src, context);
  return { run, timers, notifications, element: $, rows: () => $("docList").children.map(item => item.html).join("\n"), row: () => $("docList").children[0]?.html ?? "" };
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

test("teacher can work a mixed queue without treating pending or healthy documents as problems", async () => {
  const full = {total_pages:3,indexed_pages:3,skipped_ranges:[]};
  const partial = {total_pages:3,indexed_pages:2,skipped_ranges:[[2,2]]};
  const row = (id, filename, status, extra={}) => ({...doc(status),id,filename,...extra});
  let records = [
    row(1,"缺页.pdf","SUCCESS",{pdf_coverage:partial}),
    row(17,"失败.pdf","FAILED"),
    row(3,"旧版.pdf","SUCCESS"),
    row(4,"索引中.pdf","PROCESSING"),
    row(5,"完整.pdf","SUCCESS",{pdf_coverage:full}),
    row(6,"可用.md","SUCCESS",{file_type:"md"}),
  ];
  let requests = 0;
  const f = fixture(async (url, opts) => {
    requests++;
    if (url === "/api/courses/1/documents") return Response.json(records);
    assert.equal(url, "/api/documents/17/reindex");
    assert.equal(opts.method, "POST");
    records = records.map(r => r.id === 17 ? {...r,status:"PENDING"} : r);
    return Response.json(records[1]);
  });
  await f.run("loadDocuments();");
  f.run('setDocumentView("attention")');
  assert.equal(requests,1);
  assert.match(f.rows(), /缺页\.pdf[\s\S]*失败\.pdf[\s\S]*旧版\.pdf/);
  assert.doesNotMatch(f.rows(), /索引中\.pdf|完整\.pdf|可用\.md/);
  assert.equal(f.element("docCount").textContent,"6");
  f.run('setDocumentView("failed")');
  assert.match(f.row(), /失败\.pdf/);
  await f.run('changeDocument("17", "reindex")');
  assert.equal(f.rows(),"");
  f.run('setDocumentView("processing")');
  assert.match(f.rows(), /失败\.pdf[\s\S]*索引中\.pdf/);
  records = records.map(r => ({...r,status:"SUCCESS",pdf_coverage:full}));
  f.run('setDocumentView("attention")');
  const callback = [...f.timers.values()][0];
  await callback();
  assert.equal(f.rows(),"");
  assert.match(f.element("emptyDocumentView").textContent,/没有需处理/);
  f.run('setDocumentView("all")');
  assert.equal(f.element("docList").children.length,6);
});

test("document triage does not leak a filter to another course or a student", async () => {
  const f = fixture(async url => Response.json([
    {...doc("SUCCESS"), filename:url.endsWith("/2/documents") ? "新课.pdf" : "旧课.pdf"},
  ]));
  await f.run('loadDocuments();');
  f.run('setDocumentView("failed")');
  assert.equal(f.rows(),"");
  await f.run('state.courses=[{id:1,name:"旧课",owner_id:7},{id:2,name:"新课",owner_id:7}]; selectCourse(2,false);');
  assert.match(f.rows(),/新课\.pdf/);
  assert.equal(f.element("documentView").value,"all");
  f.run('state.user={role:"STUDENT"}; setDocumentView("failed"); renderDocuments()');
  assert.match(f.rows(),/新课\.pdf/);
  assert.equal(f.element("documentListTitle").textContent,"全部资料");
});

test("PDF preview ignores a replaced file, can retry parse errors, and never submits indexing", async () => {
  let release;
  let requests = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const f = fixture(async (url, options) => {
    assert.equal(url,"/api/courses/1/documents/pdf-preview");
    assert.equal(options.method,"POST");
    if (++requests === 1) return pending;
    if (requests === 2) return Response.json({detail:"文件无法读取"},{status:422});
    return Response.json({total_pages:3,text_pages:0,skipped_ranges:[[1,3]]});
  });
  f.run('chooseFile({name:"first.pdf",size:10});');
  const old = f.run('checkSelectedPdf()');
  await f.run('checkSelectedPdf()');
  assert.equal(requests,1);
  f.run('chooseFile({name:"second.pdf",size:12});');
  release(Response.json({total_pages:1,text_pages:1,skipped_ranges:[]}));
  await old;
  assert.equal(f.element("pdfPreviewStatus").textContent,"");
  await f.run("checkSelectedPdf()");
  assert.match(f.element("pdfPreviewStatus").textContent,/无法读取.*直接上传/);
  assert.equal(f.element("pdfPreviewBtn").disabled,false);
  await f.run("checkSelectedPdf()");
  assert.match(f.element("pdfPreviewStatus").textContent,/0\/3 页可提取文字，尚未建立索引/);
  assert.match(f.element("pdfPreviewStatus").textContent,/第 1–3 页/);
  f.run('chooseFile({name:"notes.md",size:15});');
  await f.run("checkSelectedPdf()");
  assert.equal(requests,3);
});

test("teacher retrieval preview retains question on failure, retries, and ignores stale course results", async () => {
  let n=0, release;
  const late = new Promise(resolve => release=resolve);
  const f = fixture(async (url, opts) => {
    if (url === "/api/courses/2/documents") return Response.json([]);
    assert.equal(url, "/api/courses/1/documents/retrieval-preview");
    assert.equal(JSON.parse(opts.body).question,"deadline");
    if (++n === 1) return Response.json({}, {status:503});
    if (n === 2) return Response.json({has_indexed_documents:true,hits:[{filename:"syllabus.pdf",page:3,snippet:"<b>Friday</b>"}]});
    return late;
  });
  f.run('state.user={role:"TEACHER",id:7}; state.courses=[{id:1,name:"A",owner_id:7},{id:2,name:"B",owner_id:7}]; $("retrievalQuestion").value="deadline";');
  await f.run("runRetrievalPreview()");
  assert.match(f.element("retrievalStatus").textContent,/可重试/);
  assert.equal(f.element("retrievalQuestion").value,"deadline");
  await f.run("runRetrievalPreview()");
  assert.match(f.element("retrievalStatus").textContent,/命中 1 个片段/);
  const row=f.element("retrievalHits").children[0];
  assert.match(row.children[0].textContent,/第 3 页/);
  assert.equal(row.children[1].textContent,"<b>Friday</b>");
  const stale=f.run("runRetrievalPreview()");
  await f.run("runRetrievalPreview()");
  assert.equal(n,3);
  await f.run("selectCourse(2,false)");
  release(Response.json({has_indexed_documents:true,hits:[{filename:"old",page:1,snippet:"old"}]}));
  await stale;
  assert.equal(f.element("retrievalQuestion").value,"");
  assert.equal(f.element("retrievalHits").children.length,0);
  assert.equal(f.element("retrievalStatus").textContent,"");
  f.run('state.user={role:"STUDENT",id:7}; $("retrievalQuestion").value="deadline";');
  await f.run("runRetrievalPreview()");
  assert.equal(n,3);
});

test("saved retrieval check compares document identity and page and stays in its own course", async () => {
  const saved = new Map();
  const hit = {document_id:11,filename:"same.pdf",page:3,snippet:"Friday"};
  let hits = [{...hit,document_id:22}];
  const f = fixture(async (url,opts) => {
    assert.equal(url,"/api/courses/1/documents/retrieval-preview");
    assert.deepEqual(JSON.parse(opts.body),{question:"deadline",expected_document_id:11});
    return Response.json({has_indexed_documents:true,expected_available:true,hits});
  },saved);
  f.run('state.user={role:"TEACHER",id:7}; state.courses=[{id:1,owner_id:7},{id:2,owner_id:7}]; saveRetrievalCheck({question:"deadline",document_id:11,filename:"same.pdf",page:3})');
  await f.run("runRetrievalPreview(null,readRetrievalCheck())");
  assert.match(f.element("retrievalStatus").textContent,/未命中/);
  hits = [hit];
  await f.run("runRetrievalPreview(null,readRetrievalCheck())");
  assert.match(f.element("retrievalStatus").textContent,/命中第 1/);
  assert.equal(f.run("state.currentCourseId=2; readRetrievalCheck()"),null);
  assert.equal(f.run("state.currentCourseId=1; state.user.id=8; readRetrievalCheck()"),null);
  assert.equal(saved.size,1);
});
