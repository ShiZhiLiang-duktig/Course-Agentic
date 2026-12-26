"""Standalone loopback-only synthetic study demo. No application imports or dependencies."""
import argparse
import json
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "static"
COURSE = {"id": 900000001, "name": "检索系统示例课 · 本地演示"}
TOKEN = "synthetic-demo-only"
DOCS = [
    {"id": 1, "filename": "示例讲义 A.pdf", "file_type": "pdf", "status": "SUCCESS", "chunk_count": 3, "size": 0, "created_at": "2026-01-01T08:00:00Z"},
    {"id": 2, "filename": "示例讲义 B.pdf", "file_type": "pdf", "status": "SUCCESS", "chunk_count": 5, "size": 0, "created_at": "2026-01-01T08:00:00Z"},
]
ITEMS = [
    {"id": "9007199254740993", "question": "Recall@5 衡量什么？",
     "answer": "Recall@5 衡量前五个检索结果找回了多少相关资料，占全部相关资料的比例。",
     "sources": [{"filename": "示例讲义 A.pdf", "page": 3}], "created_at": "2026-01-01T09:00:00Z"},
    {"id": "9007199254740992", "question": "资料不足时应该怎么办？",
     "answer": "这一条样例未保存引用，不能用于带来源的闭卷练习。",
     "sources": [], "created_at": "2026-01-01T08:59:00Z"},
    {"id": "9007199254740991", "question": "MRR 为什么关注首次命中？",
     "answer": "MRR 取每个问题第一个相关结果排名的倒数，再对问题求平均；越早找到相关结果，得分越高。",
     "sources": [{"filename": "示例讲义 B.pdf", "page": 5}], "created_at": "2026-01-01T08:58:00Z"},
]
COURSE_PREFIX = f"/api/courses/{COURSE['id']}"
ASSETS = {
    "/static/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/static/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/static/vendor/lucide.min.js": ("vendor/lucide.min.js", "text/javascript; charset=utf-8"),
}
START_JS = """
try {
  sessionStorage.setItem("yzh_token", TOKEN_PLACEHOLDER);
  sessionStorage.setItem("yzh_user", USER_PLACEHOLDER);
} catch {
  document.getElementById("sampleAuthStatus").textContent =
    "浏览器禁止会话存储，无法进入本地样例；请允许当前本地地址使用存储后刷新。";
}
"""
DEMO_CSS = """
#sampleStatus { margin: 0; padding: 12px 20px; color: #17231d; background: #e7f3d9; font-weight: 600; line-height: 1.5; }
#authView #loginForm, #authView .demo-accounts, #authView .auth-legal { display:none!important; }
#composer, .composer-meta, .prompt-grid, #newChatBtn, #logoutBtn { display:none!important; }
#emptyState .empty-hint { max-width: 34rem; }
"""


def demo_html():
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    replacements = {
        '<link rel="stylesheet" href="/static/styles.css" />':
            '<link rel="stylesheet" href="/static/styles.css" /><link rel="stylesheet" href="/demo/style.css" />',
        '<div class="workspace-body">':
            '<p id="sampleStatus" role="status">本地样例 · 全部数据均为合成夹具；不调用模型、不连接真实课程。'
            '仅体验历史问答与浏览器复习笔记本。</p><div class="workspace-body">',
        '<p>使用课程账号登录，继续你的研究与学习。</p>':
            '<p id="sampleAuthStatus" role="status">正在打开本地合成样例；若未进入，请刷新页面。</p>',
        '今天想从资料中<br />了解什么？': '体验样例课程<br />从历史问答开始复习',
        '问题越具体，检索到的课程内容越准确。':
            '打开下方「我的问答记录」，勾选 Recall@5 与下一页 MRR，开始闭卷自测。'
            '先回想，再查看带原始页码的合成参考答案。',
        '<script src="/static/app.js" defer></script>':
            '<script src="/demo/start.js" defer></script><script src="/static/app.js" defer></script>',
        '回答仅基于当前课程资料': '合成来源，不是实时检索',
        '私有知识空间': '本地演示空间',
        '<p class="eyebrow">ASK YOUR COURSE</p>': '<p class="eyebrow">SYNTHETIC STUDY DEMO</p>',
    }
    for old, new in replacements.items():
        if html.count(old) != 1:
            raise RuntimeError(f"Demo UI contract changed: {old}")
        html = html.replace(old, new, 1)
    return html


class DemoServer(ThreadingHTTPServer):
    def __init__(self, fail_pagination_once=False):
        # Let the OS select a fresh port; it separates this browser origin from normal application storage.
        self.html = demo_html().encode("utf-8")
        # A synthetic, non-numeric per-launch account also isolates notebooks even if a port is reused.
        user = {"id": "demo-" + uuid.uuid4().hex, "username": "样例学生（合成）", "role": "STUDENT"}
        self.start_js = START_JS.replace("TOKEN_PLACEHOLDER", json.dumps(TOKEN)).replace(
            "USER_PLACEHOLDER", json.dumps(json.dumps(user, ensure_ascii=False), ensure_ascii=False)
        ).encode("utf-8")
        self.fail_pagination_once = fail_pagination_once
        super().__init__(("127.0.0.1", 0), DemoHandler)


class DemoHandler(BaseHTTPRequestHandler):
    def reply(self, status, value, content_type="application/json; charset=utf-8"):
        data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def error_json(self, status, detail):
        self.reply(status, {"detail": detail})

    def valid_origin(self):
        host = f"127.0.0.1:{self.server.server_port}"
        # Reject alternate Host/DNS-rebinding and cross-origin requests; no CORS headers.
        return (self.headers.get("Host") == host and
                self.headers.get("Origin", f"http://{host}") == f"http://{host}" and
                self.headers.get("Sec-Fetch-Site") not in {"cross-site"})

    def authorized(self):
        return self.headers.get("Authorization") == f"Bearer {TOKEN}"

    def do_GET(self):
        if not self.valid_origin():
            return self.error_json(403, "仅支持本地样例地址")
        path = urlsplit(self.path).path
        if path == "/":
            return self.reply(200, self.server.html, "text/html; charset=utf-8")
        if path == "/demo/start.js":
            return self.reply(200, self.server.start_js, "text/javascript; charset=utf-8")
        if path == "/demo/style.css":
            return self.reply(200, DEMO_CSS.encode("utf-8"), "text/css; charset=utf-8")
        if path in ASSETS:
            filename, content_type = ASSETS[path]
            return self.reply(200, (STATIC / filename).read_bytes(), content_type)
        if path in {"/api/courses", COURSE_PREFIX + "/documents"}:
            if not self.authorized():
                return self.error_json(401, "仅支持合成会话")
            return self.reply(200, [COURSE] if path == "/api/courses" else DOCS)
        return self.error_json(404, "此本地样例不提供该资源")

    def do_POST(self):
        if not self.valid_origin():
            return self.error_json(403, "仅支持本地样例地址")
        if urlsplit(self.path).path != COURSE_PREFIX + "/qa-history/search":
            return self.error_json(405, "本地样例仅提供合成历史问答查询，不支持实时生成或写入")
        if not self.authorized():
            return self.error_json(401, "仅支持合成会话")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096 or self.headers.get_content_type() != "application/json":
                raise ValueError()
            request = json.loads(self.rfile.read(size))
            if not isinstance(request, dict):
                raise ValueError()
            query, before = request.get("query"), request.get("before_id")
            if not isinstance(query, str) or len(query) > 200 or (
                before is not None and (not isinstance(before, str) or before not in {item["id"] for item in ITEMS})
            ):
                raise ValueError()
        except (ValueError, UnicodeError):
            return self.error_json(400, "查询条件无效")
        if before is not None and self.server.fail_pagination_once:
            self.server.fail_pagination_once = False
            return self.error_json(503, "合成分页故障，请重试")
        matches = [item for item in ITEMS if query.strip().casefold() in item["question"].casefold()
                   and (before is None or int(item["id"]) < int(before))]
        page = matches[:2]
        return self.reply(200, {"items": page, "next_before_id": page[-1]["id"] if len(matches) > 2 else None})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fail-pagination-once", action="store_true", help="演示第一次翻页失败后重试")
    args = parser.parse_args()
    with DemoServer(args.fail_pagination_once) as server:
        print(f"本地样例课程（无密钥、合成数据）：http://127.0.0.1:{server.server_port}/", flush=True)
        print("Ctrl+C 停止。重启会创建新样例身份；当前样例笔记仅保存在对应浏览器地址。", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
