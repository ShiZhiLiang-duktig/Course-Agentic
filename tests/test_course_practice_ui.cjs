const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),test=require("node:test"),vm=require("node:vm"),{webcrypto}=require("node:crypto");
const app=fs.readFileSync(path.join(__dirname,"../static/app.js"),"utf8");
class Element{
  constructor(tag=""){this.tag=tag;this.children=[];this.events={};this.style={};this.value="";this.dataset={};this.classList={add(){},remove(){},toggle(){}};}
  set innerHTML(text){this.html=text;this.children=[];}
  set textContent(text){this.text=text;this.children=[];}
  get textContent(){return (this.text||"")+this.children.map(c=>c.textContent).join("");}
  addEventListener(name,cb){this.events[name]=cb;}
  setAttribute(name,value){this[name]=value;}
  append(...children){this.children.push(...children);}
  appendChild(child){this.children.push(child);}
  replaceChildren(...children){this.text="";this.children=children;}
  showModal(){this.open=true;}
  close(){this.open=false;}
}
const first={id:"11111111-1111-4111-8111-111111111111",title:"<b>课件练习</b>",question:"如何计算？",reference_answer:"第一行\n第二行",published_at:"2026-12-30T00:00:00Z",withdrawn_at:null};
function fixture(fetch){
  const els=new Map(),$=id=>{if(!els.has(id))els.set(id,new Element());return els.get(id);};
  let confirmed=true,failStore=false;
  const storage=new Map();
  const ctx=vm.createContext({fetch,AbortController,Response,crypto:webcrypto,window:{confirm:()=>confirmed},
    localStorage:{getItem:key=>storage.get(key)??null,setItem:(k,v)=>{if(failStore)throw Error("quota");storage.set(k,v);},removeItem:k=>{if(failStore)throw Error("quota");storage.delete(k);}},
    sessionStorage:{getItem:()=>null},document:{getElementById:$,createElement:t=>new Element(t),querySelectorAll:()=>[],addEventListener(){},body:new Element()}});
  vm.runInContext(app+`
    state.user={id:1,role:"TEACHER"};state.token="owner";state.currentCourseId=11;
    state.courses=[{id:11,name:"A",owner_id:1},{id:12,name:"B",owner_id:3}];
  `,ctx);
  return {$,run:s=>vm.runInContext(s,ctx),confirm:value=>confirmed=value,
    storage,failStore:value=>failStore=value,
    type(title,question,answer="参考答案"){$("practiceTitle").value=title;$("practiceQuestion").value=question;$("practiceAnswer").value=answer;},
    preview(){return vm.runInContext("previewPractice({preventDefault(){}})",ctx);},
    publish(){return vm.runInContext("publishPractice()",ctx);}};
}

test("preview is not publication; retry retains exact reviewed text and identifier across dialog close",async()=>{
  let posts=0,gets=0;
  const captured=[];
  const f=fixture(async(url,opts)=>{
    assert.equal(url,"/api/courses/11/practice");
    if(opts.method==="POST"){
      const payload=JSON.parse(opts.body); captured.push(payload);
      if(++posts===1)return Response.json({}, {status:503});
      return Response.json({created:false,practice:{...first,id:payload.request_id,title:payload.title,question:payload.question,reference_answer:payload.reference_answer}});
    }
    gets++;
    return Response.json({items:posts===2?[first]:[],next_before_id:null});
  });
  await f.run("openPractices()");
  f.type("  <b>课件练习</b>  "," 如何计算？ "," 第一行\n第二行 ");
  f.preview();
  assert.match(f.$("practiceActionStatus").textContent,/尚未发布/);
  assert.equal(f.$("practicePreviewTitle").textContent,"<b>课件练习</b>");
  assert.equal(f.$("practicePreviewAnswer").textContent,"第一行\n第二行");
  await f.publish();
  assert.equal(posts,0);
  f.run("editPractice()");
  assert.equal(f.$("practiceTitle").value,"  <b>课件练习</b>  ");
  f.preview();
  f.$("confirmPractice").checked=true;
  await f.publish();
  assert.equal(posts,1);
  assert.match(f.$("practiceActionStatus").textContent,/内容已保留/);
  assert.equal(f.$("editPracticeBtn").disabled,true);
  assert.equal(f.$("publishPracticeBtn").disabled,true);
  f.run("closePractices()");
  await f.run("openPractices()");
  assert.equal(f.$("practicePreviewTitle").textContent,"<b>课件练习</b>");
  f.$("confirmPractice").checked=true;
  await f.publish();
  assert.deepEqual(captured[0],captured[1]);
  assert.equal(captured[0].title,"<b>课件练习</b>");
  assert.equal(captured[0].reference_answer,"第一行\n第二行");
  assert.equal(captured[0].confirmed,true);
  assert.match(f.$("practiceActionStatus").textContent,/未重复创建/);
  assert.equal(f.$("practiceTitle").value,"");
  assert.equal(gets,3);
});

test("student paginated read, failure retains prior page, access denial clears data, no publish controls",async()=>{
  let gets=0;
  const second={...first,id:"22222222-2222-4222-8222-222222222222",title:"另一条"};
  const f=fixture(async(url,opts)=>{
    assert.notEqual(opts.method,"POST");
    if(++gets===1)return Response.json({items:[first],next_before_id:first.id});
    if(gets===2)return Response.json({}, {status:503});
    if(gets===3)return Response.json({items:[second],next_before_id:null});
    return Response.json({}, {status:403});
  });
  f.run('state.user={id:2,role:"STUDENT"};state.token="student";');
  await f.run("openPractices()");
  assert.equal(f.run("practiceSession.draft"),null);
  assert.match(f.$("practicesList").textContent,/<b>课件练习<\/b>/);
  assert.equal(f.$("practicesList").children[0].children.length,9);
  assert.doesNotMatch(f.$("practicesList").textContent,/第一行/);
  await f.run("loadPractices(practiceSession,true)");
  assert.match(f.$("practicesStatus").textContent,/保留已有结果/);
  assert.equal(f.$("practicesList").children.length,1);
  await f.run("loadPractices(practiceSession,true)");
  assert.match(f.$("practicesStatus").textContent,/已加载 2 条.*末尾/);
  assert.equal(f.$("practicesList").children.length,2);
  await f.run("publishPractice()");
  assert.equal(gets,3);
  await f.run("loadPractices(practiceSession)");
  assert.equal(f.$("practicesList").textContent,"");
  assert.match(f.$("practicesStatus").textContent,/重试/);
});

test("stale failed read cannot clear another course/account list and draft scoping is isolated",async()=>{
  let finish;
  const old=new Promise(resolve=>finish=resolve);
  const f=fixture(async(url)=>{
    if(url.includes("/11/"))return old;
    return Response.json({items:[{...first,title:"new course"}],next_before_id:null});
  });
  const pending=f.run("openPractices()");
  f.run('closePractices();state.user={id:3,role:"TEACHER"};state.token="new-owner";state.currentCourseId=12;');
  await f.run("openPractices()");
  assert.match(f.$("practicesList").textContent,/new course/);
  finish(Response.json({}, {status:403}));
  await pending;
  assert.match(f.$("practicesList").textContent,/new course/);
  f.type("private new draft","new draft body");
  f.preview();
  f.run('closePractices();state.user={id:2,role:"STUDENT"};state.token="student";');
  await f.run("openPractices()");
  assert.equal(f.$("practicePreviewTitle").textContent,"");
  assert.equal(f.run("practiceSession.draft"),null);
});

test("withdraw cancel and failure, successful retry refreshes the live list",async()=>{
  let posts=0,gets=0;
  const f=fixture(async(url,opts)=>{
    if(opts.method==="POST"){
      assert.equal(url,"/api/courses/11/practice/"+first.id+"/withdraw");
      return ++posts===1?Response.json({}, {status:503}):Response.json({...first,withdrawn_at:"2026-12-30T00:01:00Z"});
    }
    return Response.json({items:++gets===1?[first]:[],next_before_id:null});
  });
  await f.run("openPractices()");
  f.confirm(false);
  await f.run('withdrawPractice(practiceSession,"'+first.id+'")');
  assert.equal(posts,0);
  f.confirm(true);
  await f.run('withdrawPractice(practiceSession,"'+first.id+'")');
  assert.match(f.$("practiceActionStatus").textContent,/再次撤回/);
  assert.equal(f.$("practicesList").children.length,1);
  await f.run('withdrawPractice(practiceSession,"'+first.id+'")');
  assert.match(f.$("practiceActionStatus").textContent,/已撤回/);
  assert.match(f.$("practicesStatus").textContent,/暂无已发布/);
  assert.equal(f.$("practicesList").children.length,0);
});

test("student self-check reveals reference explicitly, saves only account/course/task scoped mark, quota retry and undo", async()=>{
  let requests=0;
  const f=fixture(async(url,opts)=>{
    assert.notEqual(opts.method,"POST"); requests++;
    return Response.json({items:[first],next_before_id:null});
  });
  f.run('state.user={id:2,role:"STUDENT"};state.token="student";');
  await f.run("openPractices()");
  const card=()=>f.$("practicesList").children[0];
  const reveal=()=>card().children[3], answer=()=>card().children[4], progress=()=>card().children[5], complete=()=>card().children[6];
  const key="yzh_practice_done_v1:2:11:"+first.id;
  assert.equal(answer().textContent,"");
  assert.equal(complete().disabled,true);
  complete().events.click();
  assert.equal(f.storage.size,0);
  reveal().events.click();
  assert.match(answer().textContent,/第一行/);
  assert.equal(complete().disabled,false);
  f.failStore(true); complete().events.click();
  assert.match(progress().textContent,/待练习.*未能保存/);
  assert.equal(f.storage.size,0);
  f.failStore(false); complete().events.click();
  assert.match(progress().textContent,/已自评完成/);
  assert.deepEqual([...f.storage],[[key,"1"]]); assert.equal(requests,1);
  reveal().events.click(); assert.equal(answer().textContent,"");
  f.run("closePractices()"); await f.run("openPractices()");
  assert.match(progress().textContent,/已自评完成/); assert.equal(answer().textContent,"");
  f.run('closePractices();state.user={id:6,role:"STUDENT"};state.token="other";');
  await f.run("openPractices()"); assert.match(progress().textContent,/待练习/);
  f.run('closePractices();state.user={id:2,role:"STUDENT"};state.token="student";state.currentCourseId=12;');
  await f.run("openPractices()"); assert.match(progress().textContent,/待练习/);
  f.run('closePractices();state.currentCourseId=11;'); await f.run("openPractices()");
  assert.match(progress().textContent,/已自评完成/);
  f.failStore(true); complete().events.click();
  assert.match(progress().textContent,/已自评完成.*未能保存/);
  f.failStore(false); complete().events.click();
  assert.equal(f.storage.size,0); assert.match(progress().textContent,/待练习/); assert.equal(complete().disabled,true);
});
test("corrupt progress does not overwrite, stale tab state requires deliberate retry, old card cannot write after course switch",async()=>{
  const f=fixture(async()=>Response.json({items:[first],next_before_id:null}));
  f.run('state.user={id:2,role:"STUDENT"};state.token="student";');
  const key="yzh_practice_done_v1:2:11:"+first.id;
  f.storage.set(key,"bad"); await f.run("openPractices()");
  const card=()=>f.$("practicesList").children[0];
  card().children[3].events.click();
  assert.equal(card().children[6].disabled,true); assert.match(card().children[5].textContent,/无法读取/);
  card().children[6].events.click(); assert.equal(f.storage.get(key),"bad");
  f.storage.delete(key); await f.run("loadPractices(practiceSession)");
  card().children[3].events.click(); f.storage.set(key,"1"); card().children[6].events.click();
  assert.equal(f.storage.get(key),"1"); assert.match(card().children[5].textContent,/另一页面已修改/);
  const old=card().children[6];
  f.run('closePractices();state.currentCourseId=12;'); await f.run("openPractices()");
  old.events.click(); assert.equal(f.storage.get(key),"1");
});
test("demo and unsafe numeric account identities cannot open practices",async()=>{
  const f=fixture(async()=>{throw Error("should not fetch");});
  f.run('state.user={id:"demo-123",role:"STUDENT"};'); await f.run("openPractices()");
  assert.equal(f.run("practiceSession"),null);
  f.run('state.user={id:9007199254740992,role:"STUDENT"};'); await f.run("openPractices()");
  assert.equal(f.run("practiceSession"),null);
});

const retryKey="yzh_practice_retry_v1:2:11";
function student(f) { f.run('state.user={id:2,role:"STUDENT"};state.token="student";'); }
function frozenDay(f, day) {
  // Freeze at local 23:55, not UTC midnight; same local dates in any test TZ.
  f.run(`OriginalDate = globalThis.RealDate || Date; globalThis.RealDate=OriginalDate;
     globalThis.Date=class extends OriginalDate {constructor(...args){super(...(args.length?args:[2026,11,${day},23,55]));}};`);
}
test("revealing enables next local day, no duplicates or text copies, completion independent and quota retries", async()=>{
  const f=fixture(async(url,opts)=>{
    assert.notEqual(opts.method,"POST");
    return Response.json({items:[first],next_before_id:null});
  });
  student(f); frozenDay(f,31); await f.run("openPractices()");
  const card=f.$("practicesList").children[0];
  const [reveal,answer,progress,complete,retryStatus,schedule]=card.children.slice(3);
  assert.equal(schedule.disabled,true);
  schedule.events.click(); assert.equal(f.storage.size,0);
  reveal.events.click();
  assert.equal(schedule.disabled,false);
  f.failStore(true); schedule.events.click();
  assert.match(retryStatus.textContent,/无法保存/); assert.equal(f.storage.size,0);
  f.failStore(false); schedule.events.click(); schedule.events.click();
  assert.deepEqual(JSON.parse(f.storage.get(retryKey)),[{id:first.id,due:"2027-01-01"}]);
  assert.equal(schedule.disabled,true);
  assert.match(f.$("practiceRetryOpenBtn").textContent,/到期 0/);
  complete.events.click();
  assert.equal(f.storage.get("yzh_practice_done_v1:2:11:"+first.id),"1");
  assert.deepEqual(JSON.parse(f.storage.get(retryKey)),[{id:first.id,due:"2027-01-01"}]);
  assert.match(progress.textContent,/已自评完成/);
  f.run("openPracticeRetryQueue()");
  assert.match(f.$("practiceRetryStatus").textContent,/今日暂无到期/);
  assert.equal(f.$("practicesList").children.length,0);
  assert.equal(f.$("practiceRetryList").children[0].children[1].textContent,"查看安排");
  f.run("closePractices()");
});
test("due older-than-page item fetched by current ID, hidden answer, failed or denied read differs from withdrawn",async()=>{
  let mode="success", reads=0;
  const f=fixture(async(url,opts)=>{
    assert.notEqual(opts.method,"POST");
    if(url.endsWith("/practice"))return Response.json({items:[],next_before_id:null});
    assert.equal(url,"/api/courses/11/practice/"+first.id); assert.equal(opts.cache,"no-store"); reads++;
    if(mode==="success")return Response.json(first);
    if(mode==="withdrawn")return Response.json({detail:{code:"practice_unavailable"}},{status:404});
    if(mode==="wrong-id")return Response.json({...first,id:"33333333-3333-4333-8333-333333333333"});
    if(mode==="denied")return Response.json({}, {status:403});
    return Response.json({}, {status:503});
  });
  student(f); frozenDay(f,31);
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2026-12-31"}]));
  await f.run("openPractices()"); f.run("openPracticeRetryQueue()");
  assert.match(f.$("practiceRetryStatus").textContent,/到期 1/);
  const read=()=>f.$("practiceRetryList").children[0].children[1].events.click();
  const detail=f.$("practiceRetryDetail");
  await read();
  assert.match(detail.textContent,/如何计算/); assert.doesNotMatch(detail.textContent,/第一行/);
  detail.children[0].children[3].events.click();
  assert.match(detail.textContent,/第一行/);
  mode="fail"; await read();
  assert.doesNotMatch(detail.textContent,/如何计算|第一行/); assert.match(detail.textContent,/安排保留/);
  mode="denied"; await detail.children[0].events.click();
  assert.match(detail.textContent,/无法访问课程.*安排保留/);
  mode="wrong-id"; await detail.children[0].events.click(); assert.match(detail.textContent,/格式异常/);
  mode="success"; await detail.children[0].events.click();
  assert.match(detail.textContent,/如何计算/); assert.doesNotMatch(detail.textContent,/第一行/);
  mode="withdrawn"; await read();
  assert.match(detail.textContent,/不可用/); assert.doesNotMatch(detail.textContent,/如何计算|第一行/);
  f.failStore(true); detail.children[0].events.click();
  assert.match(f.$("practiceRetryStatus").textContent,/原安排保留/);
  assert.equal(JSON.parse(f.storage.get(retryKey)).length,1);
  f.failStore(false); detail.children[0].events.click();
  assert.equal(JSON.parse(f.storage.get(retryKey)).length,0);
  assert.match(f.$("practiceRetryStatus").textContent,/暂无待重练/);
  assert.equal(reads,6);
});
test("requeue tomorrow after fresh reveal, stale read fenced by close/account switch, corrupt records preserved",async()=>{
  let pendingResolve,hold=false;
  const f=fixture(async(url)=>{
    if(url.endsWith("/practice"))return Response.json({items:[],next_before_id:null});
    if(hold)return new Promise(resolve=>pendingResolve=resolve);
    return Response.json(first);
  });
  student(f); frozenDay(f,31);
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2026-12-31"}]));
  await f.run("openPractices()"); f.run("openPracticeRetryQueue()");
  await f.$("practiceRetryList").children[0].children[1].events.click();
  const card=f.$("practiceRetryDetail").children[0];
  card.children[3].events.click(); card.children[8].events.click();
  assert.equal(JSON.parse(f.storage.get(retryKey))[0].due,"2027-01-01");
  assert.match(f.$("practiceRetryStatus").textContent,/已安排 2027-01-01/);
  assert.equal(f.$("practiceRetryDetail").textContent,"");
  hold=true;
  const pending=f.$("practiceRetryList").children[0].children[1].events.click();
  f.run('closePractices();state.user={id:6,role:"STUDENT"};state.token="other";state.currentCourseId=12;');
  await f.run("openPractices()"); f.run("openPracticeRetryQueue()");
  pendingResolve(Response.json(first)); await pending;
  assert.equal(f.$("practiceRetryDetail").textContent,""); assert.match(f.$("practiceRetryStatus").textContent,/暂无待重练/);
  f.run('closePractices();state.user={id:2,role:"STUDENT"};state.token="student";state.currentCourseId=11;');
  f.storage.set(retryKey,'[{"id":"bad","due":"2026-02-31"}]');
  await f.run("openPractices()"); f.run("openPracticeRetryQueue()");
  assert.match(f.$("practiceRetryStatus").textContent,/原记录未改动/);
  assert.equal(f.storage.get(retryKey),'[{"id":"bad","due":"2026-02-31"}]');
});

test("queue cap, stale date and invalid calendar dates cannot overwrite current saved plan", async()=>{
  const f=fixture(async(url)=>Response.json(url.endsWith("/practice")?{items:[first],next_before_id:null}:first));
  student(f); frozenDay(f,31);
  const full=Array.from({length:60},(_,i)=>({id:`00000000-0000-4000-8000-${String(i).padStart(12,"0")}`,due:"2027-01-01"}));
  f.storage.set(retryKey,JSON.stringify(full)); await f.run("openPractices()");
  const card=f.$("practicesList").children[0];
  card.children[3].events.click(); card.children[8].events.click();
  assert.match(card.children[7].textContent,/60 项/);
  assert.deepEqual(JSON.parse(f.storage.get(retryKey)),full);
  // Change from another tab; the stale card action must not overwrite the new record.
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2026-12-31"}]));
  card.children[8].events.click();
  assert.match(card.children[7].textContent,/另一页面已修改/);
  assert.equal(JSON.parse(f.storage.get(retryKey))[0].due,"2026-12-31");
  f.run("openPracticeRetryQueue()");
  await f.$("practiceRetryList").children[0].children[1].events.click();
  const retryCard=f.$("practiceRetryDetail").children[0];
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2027-01-02"}]));
  retryCard.children[3].events.click(); retryCard.children[8].events.click();
  assert.match(retryCard.children[7].textContent,/安排已变化/);
  assert.equal(JSON.parse(f.storage.get(retryKey))[0].due,"2027-01-02");
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2027-02-29"}]));
  f.run("renderPracticeRetryQueue(practiceSession)");
  assert.match(f.$("practiceRetryStatus").textContent,/无法读取/);
  assert.equal(JSON.parse(f.storage.get(retryKey))[0].due,"2027-02-29");
});

test("future arrangement can be checked or removed without attempting; late list cannot enter queue", async()=>{
  let finishList;
  const f=fixture(async(url)=>{
    if(url.endsWith("/practice"))return new Promise(resolve=>finishList=resolve);
    return Response.json(first);
  });
  student(f); frozenDay(f,31);
  f.storage.set(retryKey,JSON.stringify([{id:first.id,due:"2027-01-01"}]));
  const pending=f.run("openPractices()");
  f.run("openPracticeRetryQueue()");
  finishList(Response.json({items:[first],next_before_id:null})); await pending;
  assert.equal(f.$("practicesList").textContent,"");
  assert.match(f.$("practiceRetryStatus").textContent,/今日暂无到期/);
  const row=f.$("practiceRetryList").children[0];
  await row.children[1].events.click();
  assert.match(f.$("practiceRetryDetail").textContent,/课件练习/);
  assert.doesNotMatch(f.$("practiceRetryDetail").textContent,/如何计算|第一行/);
  row.children[2].events.click();
  assert.equal(f.$("practiceRetryDetail").textContent,"");
  assert.equal(JSON.parse(f.storage.get(retryKey)).length,0);
});
