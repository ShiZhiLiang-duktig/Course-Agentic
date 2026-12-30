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
const first={id:"11111111-1111-4111-8111-111111111111",title:"<b>课件勘误</b>",body:"第一行\n第二行",published_at:"2026-12-30T00:00:00Z",withdrawn_at:null};
function fixture(fetch){
  const els=new Map(),$=id=>{if(!els.has(id))els.set(id,new Element());return els.get(id);};
  let confirmed=true;
  const ctx=vm.createContext({fetch,AbortController,Response,crypto:webcrypto,window:{confirm:()=>confirmed},
    sessionStorage:{getItem:()=>null},document:{getElementById:$,createElement:t=>new Element(t),querySelectorAll:()=>[],addEventListener(){},body:new Element()}});
  vm.runInContext(app+`
    state.user={id:1,role:"TEACHER"};state.token="owner";state.currentCourseId=11;
    state.courses=[{id:11,name:"A",owner_id:1},{id:12,name:"B",owner_id:3}];
  `,ctx);
  return {$,run:s=>vm.runInContext(s,ctx),confirm:value=>confirmed=value,
    type(title,body){$("correctionTitle").value=title;$("correctionBody").value=body;$("correctionBody").events.input();},
    preview(){return vm.runInContext("previewCorrection({preventDefault(){}})",ctx);},
    publish(){return vm.runInContext("publishCorrection()",ctx);}};
}

test("preview is not publication; retry retains exact reviewed text and identifier across dialog close",async()=>{
  let posts=0,gets=0;
  const captured=[];
  const f=fixture(async(url,opts)=>{
    assert.equal(url,"/api/courses/11/corrections");
    if(opts.method==="POST"){
      const payload=JSON.parse(opts.body); captured.push(payload);
      if(++posts===1)return Response.json({}, {status:503});
      return Response.json({created:false,correction:{...first,id:payload.request_id,title:payload.title,body:payload.body}});
    }
    gets++;
    return Response.json({items:posts===2?[first]:[],next_before_id:null});
  });
  await f.run("openCorrections()");
  f.type("  <b>课件勘误</b>  "," 第一行\n第二行 ");
  f.preview();
  assert.match(f.$("correctionActionStatus").textContent,/尚未发布/);
  assert.equal(f.$("correctionPreviewTitle").textContent,"<b>课件勘误</b>");
  assert.equal(f.$("correctionPreviewBody").textContent,"第一行\n第二行");
  await f.publish();
  assert.equal(posts,0);
  f.run("editCorrection()");
  assert.equal(f.$("correctionTitle").value,"  <b>课件勘误</b>  ");
  f.preview();
  f.$("confirmCorrection").checked=true;
  await f.publish();
  assert.equal(posts,1);
  assert.match(f.$("correctionActionStatus").textContent,/内容已保留/);
  assert.equal(f.$("editCorrectionBtn").disabled,true);
  assert.equal(f.$("publishCorrectionBtn").disabled,true);
  f.run("closeCorrections()");
  await f.run("openCorrections()");
  assert.equal(f.$("correctionPreviewTitle").textContent,"<b>课件勘误</b>");
  f.$("confirmCorrection").checked=true;
  await f.publish();
  assert.deepEqual(captured[0],captured[1]);
  assert.equal(captured[0].title,"<b>课件勘误</b>");
  assert.equal(captured[0].body,"第一行\n第二行");
  assert.equal(captured[0].confirmed,true);
  assert.match(f.$("correctionActionStatus").textContent,/未重复创建/);
  assert.equal(f.$("correctionTitle").value,"");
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
  await f.run("openCorrections()");
  assert.equal(f.run("correctionSession.draft"),null);
  assert.match(f.$("correctionsList").textContent,/<b>课件勘误<\/b>/);
  assert.equal(f.$("correctionsList").children[0].children.length,3);
  await f.run("loadCorrections(correctionSession,true)");
  assert.match(f.$("correctionsStatus").textContent,/保留已有结果/);
  assert.equal(f.$("correctionsList").children.length,1);
  await f.run("loadCorrections(correctionSession,true)");
  assert.match(f.$("correctionsStatus").textContent,/已加载 2 条.*末尾/);
  assert.equal(f.$("correctionsList").children.length,2);
  await f.run("publishCorrection()");
  assert.equal(gets,3);
  await f.run("loadCorrections(correctionSession)");
  assert.equal(f.$("correctionsList").textContent,"");
  assert.match(f.$("correctionsStatus").textContent,/重试/);
});

test("stale failed read cannot clear another course/account list and draft scoping is isolated",async()=>{
  let finish;
  const old=new Promise(resolve=>finish=resolve);
  const f=fixture(async(url)=>{
    if(url.includes("/11/"))return old;
    return Response.json({items:[{...first,title:"new course"}],next_before_id:null});
  });
  const pending=f.run("openCorrections()");
  f.run('closeCorrections();state.user={id:3,role:"TEACHER"};state.token="new-owner";state.currentCourseId=12;');
  await f.run("openCorrections()");
  assert.match(f.$("correctionsList").textContent,/new course/);
  finish(Response.json({}, {status:403}));
  await pending;
  assert.match(f.$("correctionsList").textContent,/new course/);
  f.type("private new draft","new draft body");
  f.preview();
  f.run('closeCorrections();state.user={id:2,role:"STUDENT"};state.token="student";');
  await f.run("openCorrections()");
  assert.equal(f.$("correctionPreviewTitle").textContent,"");
  assert.equal(f.run("correctionSession.draft"),null);
});

test("withdraw cancel and failure, successful retry refreshes the live list",async()=>{
  let posts=0,gets=0;
  const f=fixture(async(url,opts)=>{
    if(opts.method==="POST"){
      assert.equal(url,"/api/courses/11/corrections/"+first.id+"/withdraw");
      return ++posts===1?Response.json({}, {status:503}):Response.json({...first,withdrawn_at:"2026-12-30T00:01:00Z"});
    }
    return Response.json({items:++gets===1?[first]:[],next_before_id:null});
  });
  await f.run("openCorrections()");
  f.confirm(false);
  await f.run('withdrawCorrection(correctionSession,"'+first.id+'")');
  assert.equal(posts,0);
  f.confirm(true);
  await f.run('withdrawCorrection(correctionSession,"'+first.id+'")');
  assert.match(f.$("correctionActionStatus").textContent,/再次撤回/);
  assert.equal(f.$("correctionsList").children.length,1);
  await f.run('withdrawCorrection(correctionSession,"'+first.id+'")');
  assert.match(f.$("correctionActionStatus").textContent,/已撤回/);
  assert.match(f.$("correctionsStatus").textContent,/暂无已发布/);
  assert.equal(f.$("correctionsList").children.length,0);
});
