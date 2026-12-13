"""Reindex recovery uses the same stored document through queue failure and retry."""
import unittest
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import documents
from app.db.models import Course, Document


class ReindexTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{tmp.name}/fixture.sqlite3")
        self.addCleanup(self.engine.dispose)
        Course.__table__.create(self.engine)
        Document.__table__.create(self.engine)
        with Session(self.engine) as db:
            db.add(Course(id=1, owner_id=10, name="Fixture"))
            db.add(Document(
                id=17, course_id=1, filename="fixture.pdf", file_type="pdf",
                md5="0" * 32, storage_path="fixture.pdf", created_by=10,
                status="FAILED", retry_count=3, error_msg="解析失败",
            ))
            db.commit()
        self.teacher = SimpleNamespace(id=10, role="TEACHER")

    def persisted(self):
        with Session(self.engine) as db:
            return db.get(Document, 17)

    async def test_failed_publish_is_retryable_without_reupload(self):
        publish = AsyncMock(side_effect=[RuntimeError("internal broker information"), None])
        with Session(self.engine) as db, patch.object(documents.mq_service, "publish_document_task", publish):
            with self.assertRaises(HTTPException) as error:
                await documents.reindex_document(17, db, self.teacher)
            self.assertEqual(error.exception.status_code, 503)
            doc = self.persisted()
            self.assertEqual(doc.status, "FAILED")
            self.assertIn("重新索引", doc.error_msg)
            self.assertNotIn("internal broker", doc.error_msg)
            retried = await documents.reindex_document(17, db, self.teacher)
            self.assertEqual(retried.status, "PENDING")
            self.assertEqual(retried.retry_count, 0)
            self.assertIsNone(retried.error_msg)
            self.assertEqual(retried.storage_path, "fixture.pdf")
            self.assertEqual([c.args for c in publish.await_args_list], [(17,), (17,)])

    async def test_publish_error_leaves_progress_from_worker(self):
        async def publish_then_disconnect(doc_id):
            with Session(self.engine) as worker:
                doc = worker.get(Document, doc_id)
                self.assertEqual(doc.status, "PENDING")
                doc.status = "PROCESSING"
                worker.commit()
            raise RuntimeError("lost publish confirmation")

        with Session(self.engine) as db, patch.object(
            documents.mq_service, "publish_document_task", publish_then_disconnect
        ):
            self.assertEqual((await documents.reindex_document(17, db, self.teacher)).status, "PROCESSING")
        self.assertEqual(self.persisted().status, "PROCESSING")

    async def test_nonowner_and_repeat_while_queued_do_not_publish(self):
        publish = AsyncMock()
        with Session(self.engine) as db, patch.object(documents.mq_service, "publish_document_task", publish):
            with self.assertRaises(HTTPException) as denied:
                await documents.reindex_document(17, db, SimpleNamespace(id=11, role="TEACHER"))
            self.assertEqual(denied.exception.status_code, 403)
            await documents.reindex_document(17, db, self.teacher)
            with self.assertRaises(HTTPException) as conflict:
                await documents.reindex_document(17, db, self.teacher)
            self.assertEqual(conflict.exception.status_code, 409)
        publish.assert_awaited_once_with(17)
