const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), test = require("node:test"), vm = require("node:vm");
const app = fs.readFileSync(path.join(__dirname, "../static/app.js"), "utf8");
class Element {
  constructor(tag="") { this.tag=tag; this.children=[]; this.events={}; this.style={}; this.value=""; this.dataset={}; this.classList={add(){},remove(){},toggle(){}}; }
  set innerHTML(text) { this.html=text; this.children=[]; }
  set textContent(text) { this.text=text; this.children=[]; }
  get textContent() { return (this.text||"")+this.children.map(c=>c.textContent).join(""); }
  addEventListener(name,cb) { this.events[name]=cb; }
  setAttribute(name,value) { this[name]=value; }
  focus() {}
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.text=""; this.children=children; }
  showModal() { this.open=true; }
  close() { this.open=false; }
}
function fixture(fetch) {
  const storage=new Map(); let failWrite=false; let writes=0;
  const elements=new Map();
  const $=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  const context=vm.createContext({fetch,AbortController,Response,clearTimeout(){},setTimeout(){},window:{},
    document:{getElementById:$,querySelectorAll:()=>[],createElement:tag=>new Element(tag),addEventListener(){},body:new Element()},
    sessionStorage:{getItem:()=>null,removeItem(){}},localStorage:{getItem:key=>storage.get(key)??null,setItem(key,value){if(failWrite)throw Error("quota");writes++;storage.set(key,value);},removeItem:key=>storage.delete(key)}});
  vm.runInContext(app+`\nstate.user={id:7,role:"STUDENT"};state.courses=[{id:1,name:"A"},{id:2,name:"B"}];state.currentCourseId=1;state.token="fixture";`,context);
  return {$,storage,failWrite:value=>{failWrite=value;},writes:()=>writes,run:src=>vm.runInContext(src,context),
    query:async value=>{$("qaHistoryQuery").value=value;await $("qaHistoryForm").events.submit({preventDefault(){}});},
    list:()=>$("qaHistoryList").textContent,
    more:()=>$("qaHistoryMore").events.click(),
    checkbox:index=>$("qaHistoryList").children[index].children[0].children[0],
    select(index,value=true){const input=this.checkbox(index);input.checked=value;input.events.change();},
    start:()=>$("qaHistoryStartReview").events.click(),
    action(name){const actions=$("reviewList").children[1];const button=actions.children.find(child=>child.className.endsWith(name));assert.ok(button);button.events.click();}};
}
const row=(question,sources=[])=>({id:"1",question,answer:"<b>历史答案[1]</b>",created_at:"2026-12-24T01:00:00Z",sources});
test("history loads, searches and pages personal snapshots; failures preserve query and prior page",async()=>{
 const requests=[];
 const replies=[
  Response.json({items:[row("第一条",[{filename:"旧讲义.pdf",page:8}])],next_before_id:"15"}),
  Response.json({}, {status:503}),
  Response.json({items:[row("第二条")],next_before_id:null}),
  Response.json({}, {status:503}),
  Response.json({items:[],next_before_id:null}),
  Response.json({items:[row("缓存题")],next_before_id:null})];
 const f=fixture(async (url,opts)=>{requests.push({url,body:JSON.parse(opts.body),headers:opts.headers});return replies.shift();});
 await f.run("openQaHistory()");
 assert.match(f.list(), /旧讲义\.pdf · 第 8 页/);
 assert.match(f.list(), /<b>历史答案\[1\]<\/b>/);
 assert.match(f.list(), /未重新核验/);
 await f.more();
 assert.match(f.$("qaHistoryStatus").textContent,/可重试/);
 assert.match(f.list(),/第一条/);
 await f.more();
 assert.match(f.list(),/第二条/);
 assert.match(f.list(),/未保存可核对的引用/);
 assert.equal(f.$("qaHistoryMore").disabled,true);
 await f.query("%_");
 assert.match(f.$("qaHistoryStatus").textContent,/保留查询条件/);
 assert.equal(f.$("qaHistoryQuery").value,"%_");
 await f.query("%_");
 assert.match(f.$("qaHistoryStatus").textContent,/没有符合/);
 await f.query("缓存");
 assert.match(f.list(),/缓存题/);
 assert.deepEqual(requests.map(r=>r.body),[
  {query:"",before_id:null},{query:"",before_id:"15"},{query:"",before_id:"15"},
  {query:"%_",before_id:null},{query:"%_",before_id:null},{query:"缓存",before_id:null}]);
 assert.ok(requests.every(r=>r.url==="/api/courses/1/qa-history/search"&&r.headers.Authorization==="Bearer fixture"));
});
test("stale searches cannot show previous course or account, and revoked access clears visible records",async()=>{
 let resolveOld,resolveAccount,resolveSearch;
 let calls=0;
 const f=fixture(async()=>{
  switch(++calls){
   case 1:return new Promise(r=>resolveOld=r);
   case 2:return Response.json({items:[row("第二门课")],next_before_id:"9"});
   case 3:return Response.json({}, {status:403});
   case 4:return new Promise(r=>resolveAccount=r);
   case 5:return Response.json({items:[row("其他账号自己的记录")],next_before_id:null});
   case 6:return new Promise(r=>resolveSearch=r);
   case 7:return Response.json({items:[row("最新关键词")],next_before_id:null});
   default:assert.fail("extra request");
  }
 });
 const old=f.run("openQaHistory()");
 f.run("closeQaHistory();state.currentCourseId=2");
 await f.run("openQaHistory()");
 resolveOld(Response.json({items:[row("第一门课私密")],next_before_id:null}));
 await old;assert.doesNotMatch(f.list(),/第一门课私密/);
 assert.match(f.list(),/第二门课/);
 await f.more();assert.equal(f.list(),"");
 assert.match(f.$("qaHistoryStatus").textContent,/无法查看/);
 f.run("closeQaHistory();state.currentCourseId=1");
 const account=f.run("openQaHistory()");
 f.run("closeQaHistory();state.user={id:8,role:'STUDENT'}");
 await f.run("openQaHistory()");
 resolveAccount(Response.json({items:[row("旧账号私密")],next_before_id:null}));
 await account;assert.doesNotMatch(f.list(),/旧账号私密/);
 const older=f.query("old"), latest=f.query("new");
 await latest;resolveSearch(Response.json({items:[row("旧关键词")],next_before_id:null}));
 await older;assert.match(f.list(),/最新关键词/);assert.doesNotMatch(f.list(),/旧关键词/);
 f.run("closeQaHistory()");assert.equal(f.list(),"");assert.equal(f.$("qaHistoryQuery").value,"");
});

test("selected history across pages is atomically saved and practiced alone with exact IDs and old references",async()=>{
 const high="9007199254740993", second="9007199254740992";
 const old={id:high,question:"已保存的旧题",answer:"已有笔记",sources:[{filename:"旧.pdf",page:9}],pending:true};
 const manual={id:"manual:1:0",question:"自建",answer:"答案",sources:[],manual:true,reference:"",pending:true};
 const key="yzh_review_v1:7:1", initial=[old,manual];
 const refs=[{filename:"讲义 A.pdf",page:3},{filename:"讲义 B.pdf",page:null}];
 const replies=[
  Response.json({items:[{...row("同名题",refs),id:high}, {...row("无来源"),id:"5"}],next_before_id:high}),
  Response.json({}, {status:503}),
  Response.json({items:[{...row("同名题",refs),id:second}],next_before_id:null})
 ];
 const f=fixture(async()=>replies.shift());
 f.storage.set(key,JSON.stringify(initial));
 await f.run("openQaHistory()");
 assert.equal(f.$("qaHistoryStartReview").disabled,true);
 assert.equal(f.checkbox(1).disabled,true);
 f.select(0);
 assert.match(f.$("qaHistoryReviewStatus").textContent,/已选 1 条（已收藏 1 条）/);
 await f.more();
 assert.match(f.$("qaHistoryReviewStatus").textContent,/已选 1 条/);
 await f.more();f.select(2);
 assert.match(f.$("qaHistoryReviewStatus").textContent,/已选 2 条（已收藏 1 条）/);
 f.failWrite(true);f.start();
 assert.equal(f.$("qaHistoryDialog").open,true);
 assert.match(f.$("qaHistoryReviewStatus").textContent,/仍保留/);
 assert.equal(f.checkbox(0).checked,true);assert.equal(f.checkbox(2).checked,true);
 assert.equal(f.storage.get(key),JSON.stringify(initial));
 f.storage.set(key,"!"); f.failWrite(false);f.start();assert.match(f.$("qaHistoryReviewStatus").textContent,/未开始复习/);
 assert.equal(f.storage.get(key),"!");f.storage.set(key,JSON.stringify(initial));
 f.start();assert.equal(f.writes(),1);
 assert.equal(f.$("qaHistoryDialog").open,false);assert.equal(f.$("reviewDialog").open,true);
 assert.match(f.$("reviewStatus").textContent,/第 1 \/ 2 题/);
 assert.doesNotMatch(f.$("reviewList").textContent,/历史答案|讲义/);
 f.action("review-practice-reveal");
 assert.match(f.$("reviewList").textContent,/未重新核验/);
 assert.match(f.$("reviewList").textContent,/\[1\] 讲义 A\.pdf · 第 3 页\[2\] 讲义 B\.pdf/);
 const notes=JSON.parse(f.storage.get(key));
 assert.deepEqual(notes.slice(1),initial);
 assert.equal(notes[0].id,second); assert.equal(notes[0].historical,true); assert.deepEqual(notes[0].sources,refs);
 f.action("review-practice-miss");f.action("review-practice-reveal");f.action("review-practice-miss");
 assert.match(f.$("reviewStatus").textContent,/本轮自测结束/);
 assert.equal(JSON.parse(f.storage.get(key)).filter(n=>n.pending).length,3);
});
test("closing, searching, revoked access and stale callbacks never save history selections",async()=>{
 const refs=[{filename:"课件.pdf",page:4}], record={...row("要清除",refs),id:"42"};
 const replies=[Response.json({items:[record],next_before_id:"42"}),Response.json({items:[record],next_before_id:"42"}),Response.json({}, {status:403}),Response.json({items:[record],next_before_id:null})];
 const f=fixture(async()=>replies.shift());
 await f.run("openQaHistory()");f.select(0);const stale=f.checkbox(0);
 await f.query("新查询");assert.equal(f.$("qaHistoryStartReview").disabled,true);
 stale.checked=true;stale.events.change();assert.equal(f.$("qaHistoryStartReview").disabled,true);
 f.select(0);await f.more();assert.equal(f.$("qaHistoryStartReview").disabled,true);
 f.start();assert.equal(f.writes(),0);
 f.run("closeQaHistory();state.currentCourseId=2");await f.run("openQaHistory()");f.select(0);
 f.run("closeQaHistory();state.user={id:8,role:'STUDENT'}");f.start();
 assert.equal(f.storage.size,0);assert.equal(f.$("qaHistoryStartReview").disabled,true);
});
