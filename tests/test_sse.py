import unittest

from app.utils.sse import sse_event


class SseTests(unittest.TestCase):
    def test_sse_format_contains_event_and_data(self):
        payload = sse_event("token", {"content": "你好"})
        self.assertTrue(payload.startswith("event: token\n"))
        self.assertIn('data: {"content": "你好"}', payload)
        self.assertTrue(payload.endswith("\n\n"))


if __name__ == "__main__":
    unittest.main()
