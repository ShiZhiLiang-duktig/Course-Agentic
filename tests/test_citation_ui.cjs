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
  }
  addEventListener() {}
  focus() {}
  appendChild(child) {
    this.children.push(child);
  }
  querySelector(selector) {
    const className = selector.slice(1);
    for (const child of this.children) {
      if (child.className === className) return child;
      const match = child.querySelector(selector);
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
    ["token", { content: "见讲义第八页。[2]" }],
    ["sources", sources],
    ["done", { cache_hit: cacheHit, latency_ms: 5 }],
  ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  let requestCount = 0;
  const context = vm.createContext({
    document: {
      body: new Element(),
      getElementById,
      createElement: (tag) => new Element(tag),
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
  assert.equal(requestCount, 1);
  const answer = getElementById("messageList").children[1];
  assert.equal(answer.querySelector(".message-bubble").textContent, "见讲义第八页。[2]");
  if (cacheHit) assert.match(getElementById("chatStatus").textContent, /命中缓存/);
  return answer.querySelector(".source-list").children;
}

for (const cacheHit of [false, true]) {
  test(`answer citation numbers identify rendered source pages (cacheHit: ${cacheHit})`, async () => {
    const chips = await simulateAnswer(cacheHit);
    assert.equal(chips.length, 3);
    assert.match(chips[0].html, /\[1\] 课程讲义\.pdf · 第 3 页/);
    assert.match(chips[1].html, /\[2\] 课程讲义\.pdf · 第 8 页/);
    assert.match(chips[1].title, /^\[2\] 课程讲义\.pdf · 第 8 页 · 相似度 88%$/);
    assert.match(chips[2].html, /\[3\] 练习册 &amp; 附录\.pdf · 第 3 页/);
  });
}
