import tempfile
import unittest
from pathlib import Path

from app.services.ingest_service import extract_chunks


class ChunkingTests(unittest.TestCase):
    def test_markdown_chunking(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "demo.md"
            file.write_text(
                "# 第一章\n\n" + "这是课程内容。" * 200,
                encoding="utf-8",
            )
            chunks = extract_chunks(file, "md")
        self.assertGreaterEqual(len(chunks), 1)
        self.assertTrue(all(chunk["text"] for chunk in chunks))
        self.assertTrue(all(chunk["page"] == 1 for chunk in chunks))

    def test_unknown_type_raises(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "demo.txt"
            file.write_text("hello", encoding="utf-8")
            with self.assertRaises(ValueError):
                extract_chunks(file, "txt")


if __name__ == "__main__":
    unittest.main()
