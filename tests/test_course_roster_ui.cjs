const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const app = fs.readFileSync(process.env.APP_JS || path.join(__dirname,"../static/app.js"),"utf8");
function fixture(fetch) {
  const elements = new Map();
  const element = () => ({
    children: [], value: "", open: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    showModal() { this.open = true; }, close() { this.open = false; },
    replaceChildren(...children) { this.children = children; },
    appendChild(child) { this.children.push(child); },
  });
  const $ = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const ctx = vm.createContext({
    fetch, AbortController, Response,
    sessionStorage: { getItem: () => null },
    window: {}, document: {
      getElementById: $, createElement: element, addEventListener() {}, querySelectorAll: () => [], body: element(),
    },
  });
  vm.runInContext(app + `
    state.token = "owner-fixture";
    state.user = {id: 1, role: "TEACHER"};
    state.courses = [{id:11, owner_id:1, name:"Course A"},{id:12, owner_id:3, name:"Course B"}];
    state.currentCourseId = 11;
  `, ctx);
  const run = code => vm.runInContext(code,ctx);
  return {run, $, names: () => $("rosterList").children.map(item => item.textContent)};
}

test("roster retries failed submissions preserving exact input, handles duplicates and text safely", async () => {
  let post = 0, get = 0;
  const f = fixture(async (url, opts) => {
    assert.equal(url,"/api/courses/11/students");
    assert.equal(opts.headers.Authorization,"Bearer owner-fixture");
    if (opts.method === "POST") {
      assert.deepEqual(JSON.parse(opts.body), {username:"<b>name</b>"});
      post++;
      if (post === 1) return Response.json({}, {status:503});
      return Response.json({username:"<b>name</b>",added:post===2});
    }
    get++;
    return Response.json(post < 2 ? [] : [{username:"<b>name</b>"}]);
  });
  await f.run("openCourseRoster()");
  assert.match(f.$("rosterStatus").textContent,/暂无学生/);
  f.$("rosterUsername").value = "<b>name</b>";
  await f.run("submitRosterStudent({preventDefault(){}})");
  assert.equal(f.$("rosterUsername").value,"<b>name</b>");
  assert.match(f.$("rosterAddStatus").textContent,/输入已保留/);
  assert.equal(f.$("rosterAddBtn").disabled,false);
  await f.run("submitRosterStudent({preventDefault(){}})");
  assert.equal(f.$("rosterUsername").value,"");
  assert.match(f.$("rosterAddStatus").textContent,/已将/);
  assert.deepEqual(f.names(),["<b>name</b>"]);
  f.$("rosterUsername").value = "<b>name</b>";
  await f.run("submitRosterStudent({preventDefault(){}})");
  assert.match(f.$("rosterAddStatus").textContent,/无需重复/);
  assert.deepEqual(f.names(),["<b>name</b>"]);
  assert.equal(get,3);
});

test("a stale course roster response cannot reach a reopened roster or another account",async () => {
  let resolveOld;
  const old = new Promise(resolve => resolveOld=resolve);
  const f = fixture(async (url,opts) => {
    if (url === "/api/courses/11/students") return old;
    assert.equal(url,"/api/courses/12/students");
    assert.equal(opts.headers.Authorization,"Bearer new-owner");
    return Response.json([{username:"only-new"}]);
  });
  const pending = f.run("openCourseRoster()");
  f.run('closeCourseRoster(); state.token="new-owner"; state.user={id:3,role:"TEACHER"}; state.currentCourseId=12;');
  await f.run("openCourseRoster()");
  resolveOld(Response.json([{username:"only-old"}]));
  await pending;
  assert.deepEqual(f.names(),["only-new"]);
  assert.equal(f.$("rosterCourseName").textContent,"Course B");
});

test("nonowners and students cannot open roster, and list refresh recovers from failure",async () => {
  let gets = 0;
  const f = fixture(async () => ++gets===1 ? Response.json({}, {status:503}) : Response.json([]));
  f.run('state.currentCourseId=12;');
  await f.run("openCourseRoster()");
  assert.equal(gets,0);
  f.run('state.currentCourseId=11; state.user.role="STUDENT";');
  await f.run("openCourseRoster()");
  assert.equal(gets,0);
  f.run('state.user.role="TEACHER";');
  await f.run("openCourseRoster()");
  assert.match(f.$("rosterStatus").textContent,/刷新名单重试/);
  await f.run("loadRoster(rosterSession)");
  assert.match(f.$("rosterStatus").textContent,/暂无学生/);
  assert.equal(f.$("rosterRefreshBtn").disabled,false);
});
