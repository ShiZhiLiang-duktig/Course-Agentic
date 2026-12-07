"""Regression tests for matching answer citations to the emitted source pages."""

import unittest
from unittest.mock import patch

from app.graph import nodes
from app.services import cache_service, llm_service, rag_service


def evidence(document_id: int, filename: str, page: int, text: str, score: float) -> dict:
    return {
        "metadata": {"document_id": document_id, "filename": filename, "page": page},
        "text": text,
        "score": score,
    }


ITEMS = [
    evidence(1, "课程讲义.pdf", 3, "第一段依据", 0.96),
    evidence(1, "课程讲义.pdf", 3, "同页第二段依据", 0.91),
    evidence(1, "课程讲义.pdf", 8, "另一页依据", 0.88),
    evidence(2, "练习册.pdf", 3, "其他文档依据", 0.85),
]


class CitationTests(unittest.IsolatedAsyncioTestCase):
    async def test_prompt_numbers_match_sources_emitted_to_client(self):
        async def fake_answer(_system: str, prompt: str):
            self.assertIn("[1] 来源：课程讲义.pdf（第 3 页）\n第一段依据\n\n同页第二段依据", prompt)
            self.assertIn("[2] 来源：课程讲义.pdf（第 8 页）\n另一页依据", prompt)
            self.assertIn("[3] 来源：练习册.pdf（第 3 页）\n其他文档依据", prompt)
            self.assertNotIn("[4] 来源：", prompt)
            yield "见讲义第八页。[2]"

        with (
            patch.object(llm_service, "astream_answer", new=fake_answer),
            patch.object(nodes, "_emit") as emit,
        ):
            result = await nodes.generate_node({"question": "解释示例", "evidence": ITEMS})

        sources = result["sources"]
        self.assertEqual(result["answer"], "见讲义第八页。[2]")
        self.assertEqual([(s["document_id"], s["page"]) for s in sources], [(1, 3), (1, 8), (2, 3)])
        self.assertEqual(sources[0]["score"], 0.96)
        emit.assert_any_call({"type": "sources", "sources": sources})

    def test_empty_evidence_keeps_empty_context_and_sources(self):
        self.assertEqual(rag_service.build_context([]), "")
        self.assertEqual(rag_service.build_sources([]), [])

    def test_old_citation_cache_key_is_not_reused(self):
        key = cache_service._key(12, "  A   QUESTION ")
        self.assertEqual(key, cache_service._key(12, "a question"))
        self.assertRegex(key, r"^qa:hot:12:v2:[0-9a-f]{40}$")
        self.assertNotEqual(key, cache_service._key(13, "a question"))
