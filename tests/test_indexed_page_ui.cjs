const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), test = require("node:test");
const app = fs.readFileSync(path.join(__dirname, "../static/app.js"), "utf8");
class Element {
  constructor(){ this.children=[];this.value="";this.style={};this.classList={add(){},remove(){},toggle(){}}; }
  set textContent(x){this.text=x;this.children=[];}
  get textContent(){return (this.text||"")+this.children.map(c=>c.textContent).join("");}
  replaceChildren(...children){this.text="";this.children=children;}
  appendChild(child){this.children.push(child);}
  addEventListener(){}
  showModal(){this.open=true;}
  close(){this.open=false;}
}
function fixture(fetch){
  const m=new Map(),$=id=>{if(!m.has(id))m.set(id,new Element());return m.get(id);};
  const ctx=vm.createContext({fetch,Response,AbortController,window:{},sessionStorage:{getItem:()=>null},
    document:{getElementById:$,createElement:()=>new Element(),addEventListener(){},querySelectorAll:()=>[],body:new Element()}});
  vm.runInContext(app+`
    state.token="fixture";state.user={id:1,role:"TEACHER"};
    state.currentCourseId=11;state.courses=[{id:11,owner_id:1},{id:12,owner_id:2}];
    state.documents=[{id:21,status:"SUCCESS",filename:"<b>pdf</b>",file_type:"pdf",pdf_coverage:{total_pages:4,indexed_pages:3,skipped_ranges:[[2,2]]}},
      {id:22,status:"PENDING",file_type:"pdf"},{id:23,status:"SUCCESS",filename:"md",file_type:"md"}];
  `,ctx);
  return {$,run:code=>vm.runInContext(code,ctx)};
}
const result=(page=1,doc=21)=>Response.json({document_id:doc,page,coverage:"recorded_indexed",chunks:[{chunk_index:0,text:"<img src=x onerror=evil()>",truncated:true}],limited:true});
test("teacher selects exact document and page, failure retry retains input, literal text and limit",async()=>{
  let calls=0;const f=fixture(async(url,opts)=>{
    assert.equal(url,"/api/courses/11/documents/21/indexed-page?page=3");
    assert.equal(opts.cache,"no-store");assert.equal(opts.method,undefined);
    return ++calls===1?Response.json({}, {status:503}):result(3);
  });
  f.run('openIndexedPage(22)'); assert.equal(f.run("indexedPageSession"),null);
  f.run('state.documents.push({id:9007199254740992,status:"SUCCESS",file_type:"pdf"});openIndexedPage(9007199254740992)');
  assert.equal(f.run("indexedPageSession"),null);
  f.run('state.currentCourseId=9007199254740992;state.courses.push({id:9007199254740992,owner_id:1});openIndexedPage(21)');
  assert.equal(f.run("indexedPageSession"),null);
  f.run('state.currentCourseId=11');
  f.run('openIndexedPage(21)'); assert.equal(f.$("indexedPageDocument").textContent,"<b>pdf</b>");
  assert.equal(f.$("indexedPageNumber").max,"4");
  f.$("indexedPageNumber").value="5";
  await f.run("runIndexedPage()");
  assert.equal(calls,0);
  f.$("indexedPageNumber").value="3";
  await f.run("runIndexedPage()");
  assert.match(f.$("indexedPageStatus").textContent,/重/i);
  assert.equal(f.$("indexedPageNumber").value,"3");
  await f.run("runIndexedPage()");
  assert.match(f.$("indexedPageStatus").textContent,/部分片段/);
  assert.match(f.$("indexedPageChunks").textContent,/<img src=x onerror=evil\(\)>/);
  assert.equal(f.$("indexedPageChunks").children.length,1);
  f.run("indexedPageInputChanged()");
  assert.equal(f.$("indexedPageChunks").children.length,0);
  f.run("closeIndexedPage()");
  assert.equal(f.$("indexedPageDocument").textContent,"");
  f.run("openIndexedPage(23)");
  assert.equal(f.$("indexedPageNumber").readOnly,true);
  assert.equal(f.$("indexedPageNumber").max,"1");
});
test("scope changes and page edits cancel stale responses; students cannot open",async()=>{
  let finish, calls=0;const f=fixture(async()=>{calls++;return new Promise(resolve=>{finish=resolve;});});
  f.run('openIndexedPage(21)');
  const request=f.run("runIndexedPage()");
  f.run('state.currentCourseId=12;closeIndexedPage()');
  finish(result());await request;
  assert.equal(f.$("indexedPageChunks").children.length,0);
  f.run('state.currentCourseId=11;state.user.role="STUDENT";openIndexedPage(21)');
  assert.equal(f.run("indexedPageSession"),null);
  f.run('state.user.role="TEACHER";openIndexedPage(21)');
  const second=f.run("runIndexedPage()");
  f.$("indexedPageNumber").value="2";f.run("indexedPageInputChanged()");
  finish(result());await second;
  assert.equal(f.$("indexedPageChunks").children.length,0);
  assert.equal(calls,2);
});
