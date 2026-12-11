"""A failed generation must not become history for the retry."""
import unittest
from unittest.mock import AsyncMock, patch

from app.api import chat


class FailedChatTest(unittest.IsolatedAsyncioTestCase):
    async def test_failed_turn_is_not_persisted_and_same_question_can_retry(self):
        context = [{"role": "user", "content": "前一问"}, {"role": "assistant", "content": "完整的上一轮"}]
        source = [{"filename": "讲义.pdf", "page": 8}]
        seen = []

        async def workflow(state):
            seen.append(state["history"].copy())
            if len(seen) == 1:
                yield {"type": "token", "content": "不应进入记忆的半截回答"}
                raise RuntimeError("fixture generation failure")
            yield {"type": "token", "content": "完整回答[1]"}
            yield {"type": "final", "state": {"answer": "完整回答[1]", "sources": source}}

        async def append(_session, role, content):
            context.append({"role": role, "content": content})

        async def collect():
            return "".join([part async for part in chat._live_stream(
                "fixture", 1, 1, "原问题", list(context)
            )])

        with (
            patch.object(chat.workflow, "astream_events", workflow),
            patch.object(chat.logger, "exception"),
            patch.object(chat, "_persist_qa", return_value=17) as persist,
            patch.object(chat.session_service, "append_message", new=AsyncMock(side_effect=append)) as save,
            patch.object(chat.cache_service, "set_hot", new=AsyncMock()) as cache,
        ):
            failed = await collect()
            self.assertIn("event: error", failed)
            self.assertIn("event: done", failed)
            self.assertNotIn("event: sources", failed)
            self.assertIn('"qa_id": null', failed)
            persist.assert_not_called()
            save.assert_not_awaited()
            cache.assert_not_awaited()
            complete = await collect()
            self.assertIn('"qa_id": 17', complete)
            self.assertIn("event: sources", complete)
            persist.assert_called_once()
            cache.assert_awaited_once()
            self.assertEqual(save.await_count, 2)
            self.assertEqual(seen[0], seen[1])
            self.assertEqual(context[-2:], [
                {"role": "user", "content": "原问题"},
                {"role": "assistant", "content": "完整回答[1]"},
            ])
