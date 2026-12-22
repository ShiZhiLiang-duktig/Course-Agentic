import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException

from app.api import documents
from app.schemas.document import RetrievalPreviewIn
from app.services import vector_store


class RetrievalPreviewTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = Mock()
        self.db.get.return_value = SimpleNamespace(owner_id=7)
        self.db.query.return_value.filter.return_value.all.return_value = [(11, "syllabus.pdf")]
        self.teacher = SimpleNamespace(id=7, role="TEACHER")
        self.body = RetrievalPreviewIn(question="  drop deadline  ")

    async def test_preview_uses_existing_course_index_and_never_writes(self):
        collection = Mock()
        collection.query.return_value = {
            "documents": [["Deadline Friday", "Other course", "Stale"]],
            "metadatas": [[
                {"course_id": 1, "document_id": 11, "page": 3},
                {"course_id": 2, "document_id": 11, "page": 5},
                {"course_id": 1, "document_id": 13, "page": 2},
            ]],
            "distances": [[0.1, 0.2, 0.3]],
        }
        client = Mock()
        client.get_collection.return_value = collection
        with (patch.object(documents.embedding_service, "aembed_texts", AsyncMock(return_value=[[.1]])) as embed,
              patch.object(vector_store, "get_client", return_value=client),
              patch.object(documents.cache_service, "invalidate_course") as invalidate,
              patch.object(documents.mq_service, "publish_document_task") as publish):
            result = await documents.preview_retrieval(1, self.body, self.db, self.teacher)
        self.assertEqual(result, {"has_indexed_documents": True, "hits": [
            {"document_id": 11, "filename": "syllabus.pdf", "page": 3, "snippet": "Deadline Friday"}]})
        embed.assert_awaited_once_with(["drop deadline"])
        self.assertEqual(collection.query.call_args.kwargs["where"],
                         {"$and": [{"course_id": 1}, {"document_id": {"$in": [11]}}]})
        client.get_or_create_collection.assert_not_called()
        for mock in (collection.add, collection.delete, self.db.add, self.db.commit, invalidate, publish):
            mock.assert_not_called()

    async def test_wrong_owner_and_empty_index_do_not_embed(self):
        with patch.object(documents.embedding_service, "aembed_texts", AsyncMock()) as embed:
            with self.assertRaises(HTTPException) as ex:
                await documents.preview_retrieval(1, self.body, self.db, SimpleNamespace(id=8, role="TEACHER"))
            self.assertEqual(ex.exception.status_code, 403)
            self.db.query.return_value.filter.return_value.all.return_value = []
            result = await documents.preview_retrieval(1, self.body, self.db, self.teacher)
            self.assertEqual(result, {"has_indexed_documents": False, "hits": []})
            embed.assert_not_awaited()

    async def test_empty_hits_and_failed_index_are_distinct(self):
        with (patch.object(documents.embedding_service, "aembed_texts", AsyncMock(return_value=[[.1]])),
              patch.object(vector_store, "query", return_value=[]) as query):
            result = await documents.preview_retrieval(1, self.body, self.db, self.teacher)
            self.assertEqual(result, {"has_indexed_documents": True, "hits": []})
            query.side_effect = RuntimeError("private internals")
            with self.assertRaises(HTTPException) as ex:
                await documents.preview_retrieval(1, self.body, self.db, self.teacher)
            self.assertEqual(ex.exception.status_code, 503)
            self.assertNotIn("private", ex.exception.detail)
            query.side_effect = None
            self.assertEqual(await documents.preview_retrieval(1, self.body, self.db, self.teacher), result)

class RetrievalPreviewRouteTest(unittest.TestCase):
    def test_student_is_rejected_before_retrieval_and_owner_can_use_route(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from app.api.deps import get_current_user
        from app.db.session import get_db

        app = FastAPI()
        app.include_router(documents.router)
        db = Mock()
        db.get.return_value = SimpleNamespace(owner_id=7)
        db.query.return_value.filter.return_value.all.return_value = []
        app.dependency_overrides[get_db] = lambda: db
        user = SimpleNamespace(id=7, role="STUDENT")
        app.dependency_overrides[get_current_user] = lambda: user
        with TestClient(app) as client, patch.object(documents.embedding_service, "aembed_texts", AsyncMock()) as embed:
            url = "/api/courses/1/documents/retrieval-preview"
            self.assertEqual(client.post(url, json={"question":"test"}).status_code, 403)
            db.get.assert_not_called()
            user.role = "TEACHER"
            self.assertEqual(client.post(url, json={"question":"x"*501}).status_code, 422)
            self.assertEqual(client.post(url, json={"question":"test"}).json(),
                             {"hits": [], "has_indexed_documents": False})
            embed.assert_not_awaited()

class ExpectedDocumentTest(unittest.IsolatedAsyncioTestCase):
    async def test_unavailable_expected_document_does_not_embed_or_rebind(self):
        db = Mock()
        db.get.return_value = SimpleNamespace(owner_id=7)
        db.query.return_value.filter.return_value.all.return_value = [(22, "same.pdf")]
        teacher = SimpleNamespace(id=7, role="TEACHER")
        with patch.object(documents.embedding_service, "aembed_texts", AsyncMock()) as embed:
            missing = await documents.preview_retrieval(
                1, RetrievalPreviewIn(question="deadline", expected_document_id=11), db, teacher)
            self.assertEqual(missing, {"has_indexed_documents": True, "hits": [], "expected_available": False})
            embed.assert_not_awaited()
        with (patch.object(documents.embedding_service, "aembed_texts", AsyncMock(return_value=[[.1]])),
              patch.object(vector_store, "query", return_value=[])):
            empty = await documents.preview_retrieval(
                1, RetrievalPreviewIn(question="deadline", expected_document_id=22), db, teacher)
            self.assertEqual(empty, {"has_indexed_documents": True, "hits": [], "expected_available": True})
