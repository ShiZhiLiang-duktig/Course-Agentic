const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), test = require("node:test"), vm = require("node:vm");
const app = fs.readFileSync(path.join(__dirname,"../static/app.js"),"utf8");
class Element {
  constructor(tag="") {this.tag=tag;this.children=[];this.events={};this.style={};this.value="";this.dataset={};this.classList={add(){},remove(){},toggle(){}};}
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
const record={id:"9007199254740993",question:"private question",answer:"private answer",sources:[{filename:"hidden.pdf",page:8},{filename:"selected.pdf",page:3}]};
const report={id:"11111111-1111-4111-8111-111111111111",category:"WRONG_CITATION",description:"<b>核对</b>",shared_question:null,shared_source:{number:2,filename:"selected.pdf",page:3},status:"OPEN",handled_at:null};
function fixture(fetch){
  const els=new Map(), $=id=>{if(!els.has(id))els.set(id,new Element());return els.get(id);};
  const ctx=vm.createContext({fetch,AbortController,Response,window:{},sessionStorage:{getItem:()=>null},document:{getElementById:$,createElement:t=>new Element(t),querySelectorAll:()=>[],addEventListener(){},body:new Element()},record});
  vm.runInContext(app+`
    state.user={id:7,role:"STUDENT"};state.token="student-token";state.currentCourseId=11;
    state.courses=[{id:11,name:"A",owner_id:1},{id:12,name:"B",owner_id:3}];
    qaHistorySession={account:7,course:11,selectionVersion:0};
    $("qaHistoryDialog").open=true;
  `,ctx);
  return {$,run:s=>vm.runInContext(s,ctx),open:()=>vm.runInContext("openStudentIssue(record,qaHistorySession)",ctx)};
}

test("report defaults private, previews selected source, requires fresh consent, and retries exact id",async()=>{
  let post=0;const bodies=[];
  const f=fixture(async(url,opts)=>{
    assert.equal(url,"/api/courses/11/retrieval-issues/mine/9007199254740993");
    assert.equal(opts.headers.Authorization,"Bearer student-token");
    if(opts.method!=="POST")return Response.json(null);
    bodies.push(JSON.parse(opts.body));
    return ++post===1?Response.json({}, {status:503}):Response.json({created:true,report});
  });
  await f.open();
  assert.match(f.$("issuePreview").textContent,/不发送原问题/);
  assert.match(f.$("issuePreview").textContent,/不发送引用/);
  assert.doesNotMatch(f.$("issuePreview").textContent,/private question|private answer|hidden\.pdf/);
  assert.equal(f.$("issueSubmitBtn").disabled,true);
  f.$("issueDescription").value="<b>核对</b>";
  f.$("issueCategory").value="WRONG_CITATION";
  f.$("confirmIssueShare").checked=true;
  f.$("shareIssueSource").value="2";
  f.$("shareIssueSource").events.input();
  assert.equal(f.$("confirmIssueShare").checked,false);
  assert.equal(f.$("issueSubmitBtn").disabled,true);
  assert.match(f.$("issuePreview").textContent,/selected\.pdf · 第 3 页/);
  assert.doesNotMatch(f.$("issuePreview").textContent,/hidden\.pdf|private question/);
  await f.run("submitStudentIssue({preventDefault(){}})");
  assert.equal(post,0);
  f.$("confirmIssueShare").checked=true;
  await f.run("submitStudentIssue({preventDefault(){}})");
  assert.match(f.$("studentIssueStatus").textContent,/输入已保留/);
  assert.equal(f.$("issueDescription").value,"<b>核对</b>");
  assert.equal(f.$("confirmIssueShare").checked,false);
  f.$("confirmIssueShare").checked=true;
  await f.run("submitStudentIssue({preventDefault(){}})");
  assert.deepEqual(bodies,[{category:"WRONG_CITATION",description:"<b>核对</b>",share_question:false,source_number:2,confirmed:true},{category:"WRONG_CITATION",description:"<b>核对</b>",share_question:false,source_number:2,confirmed:true}]);
  assert.match(f.$("studentIssueResult").textContent,/待处理.*<b>核对<\/b>/s);
  assert.equal(f.$("issueSubmitBtn").disabled,true);
});

test("query failure permits retry; reopened existing report has durable status without new POST",async()=>{
  let get=0;
  const f=fixture(async(url,opts)=>{
    assert.notEqual(opts.method,"POST");
    return ++get===1?Response.json({}, {status:503}):Response.json({...report,status:"HANDLED"});
  });
  await f.open();
  assert.match(f.$("studentIssueStatus").textContent,/重新查询/);
  await f.run("loadStudentIssue(studentIssueSession)");
  assert.match(f.$("studentIssueResult").textContent,/已处理/);
  await f.run("submitStudentIssue({preventDefault(){}})");
  assert.equal(get,2);
});

test("stale report response after closing history/account switch cannot expose snapshot",async()=>{
  let finish;
  const old = new Promise(resolve=>finish=resolve);
  const f=fixture(()=>old);
  const pending=f.open();
  f.run('closeStudentIssue();state.user={id:9,role:"STUDENT"};state.token="new-token";state.currentCourseId=12;');
  finish(Response.json({...report,description:"old private snapshot"}));
  await pending;
  assert.equal(f.$("studentIssueResult").textContent,"");
  assert.equal(f.$("studentIssueDialog").open,false);
});

test("owner queue handles retry and empty results, and stale account queue responses are ignored",async()=>{
  let gets=0,posts=0,finish;
  const late = new Promise(resolve=>finish=resolve);
  const f=fixture(async(url,opts)=>{
    if(opts.method==="POST"){
      assert.equal(url,"/api/courses/11/retrieval-issues/"+report.id+"/handled");
      return ++posts===1?Response.json({}, {status:503}):Response.json({...report,status:"HANDLED"});
    }
    if(++gets===1)return Response.json({items:[report],has_more:false});
    if(gets===2)return Response.json({items:[],has_more:false});
    return late;
  });
  await f.run("openIssueQueue()");
  assert.equal(gets,0); // student
  f.run('state.user={id:1,role:"TEACHER"};state.token="owner-token";');
  await f.run("openIssueQueue()");
  assert.match(f.$("issueQueueList").textContent,/<b>核对<\/b>/);
  await f.run('handleIssueReport(issueQueueSession,"'+report.id+'")');
  assert.match(f.$("issueQueueNotice").textContent,/再次标记/);
  await f.run('handleIssueReport(issueQueueSession,"'+report.id+'")');
  assert.match(f.$("issueQueueStatus").textContent,/暂无待处理/);
  const pending=f.run("loadIssueQueue(issueQueueSession)");
  f.run('closeIssueQueue();state.user={id:3,role:"TEACHER"};state.token="other-token";state.currentCourseId=12;');
  finish(Response.json({items:[{...report,description:"old account"}],has_more:false}));
  await pending;
  assert.equal(f.$("issueQueueList").textContent,"");
});
