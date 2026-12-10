const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../static/app.js"), "utf8");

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
  click() { if (!this.hidden) { this.events.click?.(); this.onclick?.(); } }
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
  appendChild(child) {
    this.children.push(child);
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

async function simulateAnswer(cacheHit) {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const sse = [
    ["meta", { session_id: "fixture", cache_hit: cacheHit }],
    ["plan", { source: cacheHit ? "cache" : "local" }],
    ["token", { content: "见讲义第八页。[" }],
    ["token", { content: "2] 第一处[1]，第二处[1]。[99] <b>原文</b>" }],
    ["sources", sources],
    ["done", { cache_hit: cacheHit, latency_ms: 5 }],
  ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  let requestCount = 0;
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
    window: { requestAnimationFrame: (callback) => callback() },
    AbortController,
    TextDecoder,
    fetch: async (path) => {
      assert.equal(path, "/api/chat/stream");
      requestCount += 1;
      return new Response(sse);
    },
  });
  await vm.runInContext(app, context);
  await vm.runInContext('state.currentCourseId = 1; sendQuestion("解释示例")', context);
  await vm.runInContext('sendQuestion("再解释一次")', context);
  assert.equal(requestCount, 2);
  const answer = getElementById("messageList").children[1];
  const second = getElementById("messageList").children[3];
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
