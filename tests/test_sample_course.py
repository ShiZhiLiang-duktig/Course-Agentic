import json
import threading
import unittest
from http.client import HTTPConnection

from demo.sample_course import COURSE_PREFIX, DemoServer, TOKEN


class SampleCourseTest(unittest.TestCase):
    def setUp(self):
        self.server = DemoServer(fail_pagination_once=True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.headers = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, method, path, body=None, headers=None):
        conn = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            conn.request(method, path, body=json.dumps(body) if body is not None else None,
                         headers=self.headers if headers is None else headers)
            response = conn.getresponse()
            return response.status, response.read().decode("utf-8"), dict(response.getheaders())
        finally:
            conn.close()

    def test_demo_only_serves_allowlisted_assets_and_synthetic_course(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        status, html, headers = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("本地样例", html)
        self.assertIn("/demo/start.js", html)
        self.assertIn("connect-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(headers["Cache-Control"], "no-store")
        for path in ["/static/app.js", "/static/styles.css", "/static/vendor/lucide.min.js", "/demo/start.js", "/demo/style.css"]:
            self.assertEqual(self.request("GET", path)[0], 200)
        self.assertIn("检索系统示例课", self.request("GET", "/api/courses")[1])
        self.assertIn("示例讲义 A.pdf", self.request("GET", COURSE_PREFIX + "/documents")[1])
        self.assertEqual(self.request("GET", "/api/courses", headers={})[0], 401)
        self.assertEqual(self.request("GET", "/api/courses/1/documents")[0], 404)
        for path in ["/.env", "/static/../README.md", "/api/auth/me", "/api/chat/stream"]:
            self.assertEqual(self.request("GET", path)[0], 404)
        self.assertEqual(self.request("POST", "/api/chat/stream", {})[0], 405)
        self.assertEqual(self.request("POST", "/api/auth/login", {})[0], 405)

    def test_demo_identity_is_stable_until_restart_and_separate_from_real_users(self):
        first = self.request("GET", "/demo/start.js")[1]
        self.assertRegex(first, r"demo-[0-9a-f]{32}")
        self.assertEqual(first, self.request("GET", "/demo/start.js")[1])
        with DemoServer() as other:
            self.assertNotEqual(first.encode("utf-8"), other.start_js)

    def test_history_pagination_failure_retry_search_and_no_source(self):
        url = COURSE_PREFIX + "/qa-history/search"
        result = json.loads(self.request("POST", url, {"query": "", "before_id": None})[1])
        self.assertEqual([item["id"] for item in result["items"]], ["9007199254740993", "9007199254740992"])
        self.assertEqual(result["items"][0]["sources"][0]["page"], 3)
        self.assertEqual(result["items"][1]["sources"], [])
        more = {"query": "", "before_id": result["next_before_id"]}
        self.assertEqual(self.request("POST", url, more)[0], 503)
        next_page = json.loads(self.request("POST", url, more)[1])
        self.assertEqual(next_page["items"][0]["sources"][0]["page"], 5)
        self.assertIsNone(next_page["next_before_id"])
        self.assertEqual(json.loads(self.request("POST", url, {"query": "不存在"})[1])["items"], [])
        self.assertEqual(len(json.loads(self.request("POST", url, {"query": "mrr"})[1])["items"]), 1)
        for body in [[], {"query": 1}, {"query": "a" * 201}, {"query": "", "before_id": 9007199254740992}, {"query": "", "before_id": "garbage"}]:
            self.assertEqual(self.request("POST", url, body)[0], 400)
        for headers in [{"Host": "unexpected.example", **self.headers}, {"Origin": "https://example.invalid", **self.headers}, {"Sec-Fetch-Site": "cross-site", **self.headers}]:
            self.assertEqual(self.request("POST", url, {"query": ""}, headers)[0], 403)


if __name__ == "__main__":
    unittest.main()
