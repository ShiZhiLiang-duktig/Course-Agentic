import unittest
from unittest.mock import patch

from app.core.config import settings
from app.services.embedding_service import EmbeddingService


class _FakeEmbedding:
    def __init__(self, embedding, index):
        self.embedding = embedding
        self.index = index


class _FakeResponse:
    def __init__(self, data):
        self.data = data


class _FakeEmbeddingsResource:
    """记录每次请求的批量大小，并返回乱序结果以校验排序逻辑。"""

    def __init__(self):
        self.batch_sizes: list[int] = []

    def create(self, model, input):
        batch = list(input)
        self.batch_sizes.append(len(batch))
        # 故意逆序返回，模拟服务端不保证顺序
        data = [
            _FakeEmbedding([float(len(text)), float(pos)], pos)
            for pos, text in reversed(list(enumerate(batch)))
        ]
        return _FakeResponse(data)


class _FakeClient:
    def __init__(self):
        self.embeddings = _FakeEmbeddingsResource()


class EmbeddingBatchTests(unittest.TestCase):
    def setUp(self):
        self.client = _FakeClient()
        self.service = EmbeddingService()
        self.service._api_client = self.client

    def _embed(self, texts):
        with (
            patch.object(settings, "embedding_provider", "openai"),
            patch.object(settings, "embedding_api_key", "test-key"),
            patch.object(settings, "embedding_batch_size", 10),
        ):
            return self.service.embed_texts(texts)

    def test_batches_respect_size_limit(self):
        texts = [f"文本{i}" for i in range(25)]
        vectors = self._embed(texts)

        self.assertEqual(self.client.embeddings.batch_sizes, [10, 10, 5])
        self.assertEqual(len(vectors), 25)

    def test_result_order_follows_input(self):
        texts = ["一", "一二", "一二三"]
        vectors = self._embed(texts)

        # 每条向量的第 0 维是文本长度，说明顺序与输入一致
        self.assertEqual([v[0] for v in vectors], [1.0, 2.0, 3.0])

    def test_single_batch_when_under_limit(self):
        self._embed(["a", "bb"])
        self.assertEqual(self.client.embeddings.batch_sizes, [2])

    def test_empty_input_skips_api(self):
        self.assertEqual(self._embed([]), [])
        self.assertEqual(self.client.embeddings.batch_sizes, [])


if __name__ == "__main__":
    unittest.main()
