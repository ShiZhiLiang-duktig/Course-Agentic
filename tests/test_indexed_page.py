"""Indexed original-page inspection; isolated relational DB and real ephemeral Chroma."""
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch, AsyncMock
from uuid import uuid4

import chromadb
from chromadb.config import Settings
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import documents
from app.core.config import settings
from app.core.security import create_access_token
from app.db.models import Document, DocumentPdfCoverage, QARecord
from app.db.session import get_db
from app.services import vector_store
from test_course_roster import fixture_database


def seed_pages(engine, client, collection):
    fixture_database(engine)
    with Session(engine) as db:
        db.add(DocumentPdfCoverage(document_id=21, total_pages=4, indexed_pages=3, skipped_ranges=[[2, 2]]))
        for id_, kind, status in [(23, "md", "SUCCESS"), (24, "pdf", "PENDING"), (25, "pdf", "SUCCESS")]:
            db.add(Document(id=id_, course_id=11, filename="fixture.md" if kind == "md" else "legacy.pdf",
                            file_type=kind, storage_path="fixture-only", md5="0"*32, status=status, created_by=1))
        db.commit()
    client.create_collection(collection)
    with patch.object(vector_store, "get_client", return_value=client), patch.object(settings, "chroma_collection", collection):
        rows = [{"page": 1, "text": "<b>One</b>"}, {"page": 3, "text": "Third page"},
                {"page": 1, "text": "x"*1201}] + [{"page": 4, "text": f"part {i}"} for i in range(23)]
        vector_store.add_chunks(21, 11, "ignored metadata.pdf", rows, [[0.1,0.2]]*len(rows))
        vector_store.add_chunks(22, 12, "foreign.pdf", [{"page": 1, "text": "foreign secret"}], [[0.1,0.2]])
        vector_store.add_chunks(23, 11, "fixture.md", [{"page": 1, "text": "Markdown one"}], [[0.1,0.2]])
        vector_store.add_chunks(25, 11, "legacy.pdf", [{"page": 7, "text": "Legacy page seven"}], [[0.1,0.2]])


class IndexedPageTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{tmp.name}/fixture.db")
        self.addCleanup(self.engine.dispose)
        self.chroma = chromadb.EphemeralClient(settings=Settings(anonymized_telemetry=False))
        self.collection = "fixture-" + uuid4().hex
        seed_pages(self.engine, self.chroma, self.collection)
        self.addCleanup(self.chroma.delete_collection, self.collection)
        for target, value in ((settings, {"chroma_collection": self.collection}),
                              (vector_store, {"get_client": lambda: self.chroma})):
            ctx = patch.multiple(target, **value); ctx.start(); self.addCleanup(ctx.stop)
        self.embed = patch.object(documents.embedding_service, "aembed_texts", AsyncMock(side_effect=AssertionError("embedding prohibited")))
        self.embed.start()
        self.addCleanup(self.embed.stop)
        app = FastAPI()
        app.include_router(documents.router)
        def fixture_db():
            with Session(self.engine) as db:
                yield db
        app.dependency_overrides[get_db] = fixture_db
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def get(self, course=11, doc=21, page=1, user=1):
        return self.client.get(f"/api/courses/{course}/documents/{doc}/indexed-page?page={page}",
                               headers={"Authorization": f"Bearer {create_access_token(user, 'ADMIN')}"})

    def test_exact_page_and_course_bounds_literal_snapshot(self):
        result = self.get()
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.headers["cache-control"], "no-store")
        body = result.json()
        self.assertEqual(set(body), {"document_id", "filename", "page", "total_pages", "coverage", "chunks", "limited"})
        self.assertEqual((body["filename"], body["page"], body["coverage"], body["total_pages"]), ("Fixture-11.pdf", 1, "recorded_indexed", 4))
        self.assertEqual(body["chunks"], [
            {"chunk_index": 0, "text": "<b>One</b>", "truncated": False},
            {"chunk_index": 2, "text": "x"*1200, "truncated": True}])
        self.assertFalse(body["limited"])
        self.assertEqual(self.get(page=3, user=4).json()["chunks"][0]["text"], "Third page")
        missing = self.get(page=2).json()
        self.assertEqual((missing["coverage"], missing["chunks"]), ("recorded_skipped", []))
        limited = self.get(page=4).json()
        self.assertEqual(len(limited["chunks"]), 20)
        self.assertTrue(limited["limited"])
        self.assertEqual([v["chunk_index"] for v in limited["chunks"]], sorted(v["chunk_index"] for v in limited["chunks"]))
        self.assertEqual(self.get(doc=25, page=7).json()["coverage"], "unknown")
        self.assertEqual(self.get(doc=23).json()["coverage"], "markdown")
        self.assertEqual(self.get(doc=23, page=2).status_code, 422)
        self.assertEqual(self.get(page=5).status_code, 422)
        with Session(self.engine) as db:
            self.assertEqual(db.get(QARecord, 1).answer, "private fixture answer")
            self.assertEqual(db.get(Document, 21).status, "SUCCESS")

    def test_corrupt_coverage_is_unknown_not_false_confirmation(self):
        with Session(self.engine) as db:
            db.get(DocumentPdfCoverage, 21).skipped_ranges = [[2, 99]]
            db.commit()
        body = self.get(page=3).json()
        self.assertEqual((body["coverage"], body["total_pages"]), ("unknown", None))
        self.assertEqual(body["chunks"][0]["text"], "Third page")

    def test_denies_before_index_lookup_and_bad_page_constraints(self):
        with patch.object(vector_store, "read_indexed_page") as read:
            for user in (2, 3, 5, 6, 7, 8):
                self.assertEqual(self.get(user=user).status_code, 403)
            self.assertEqual(self.get(doc=22).status_code, 404)
            self.assertEqual(self.get(doc=999).status_code, 404)
            self.assertEqual(self.get(doc=24).status_code, 409)
            for page in ("0", "-1", "1.5", "1000001", "abc"):
                self.assertEqual(self.get(page=page).status_code, 422)
            read.assert_not_called()
        self.assertEqual(self.get(course=12, doc=22, user=3).json()["chunks"][0]["text"], "foreign secret")

    def test_failure_not_empty_and_malformed_projection_does_not_leak(self):
        with patch.object(vector_store, "read_indexed_page", side_effect=RuntimeError("secret internals")):
            failure = self.get()
            self.assertEqual(failure.status_code, 503)
            self.assertEqual(failure.headers["cache-control"], "no-store")
            self.assertNotIn("secret", failure.text)
        with patch.object(vector_store, "get_client") as bad:
            collection = bad.return_value.get_collection.return_value
            collection.get.return_value = {"ids":["doc_22_chunk_0"], "documents":["foreign secret"],
                "metadatas":[{"course_id":12,"document_id":22,"page":1,"chunk_index":0}]}
            response = self.get()
            self.assertEqual(response.status_code, 503)
            self.assertNotIn("foreign secret", response.text)
            bad.return_value.get_or_create_collection.assert_not_called()
        self.assertEqual(self.get().status_code, 200)

    def test_metadata_rechecked_after_index_read(self):
        # Simulate a reindex claim that happens while a page lookup is in progress.
        read = vector_store.read_indexed_page
        def raced(*args):
            answer = read(*args)
            with Session(self.engine) as db:
                db.get(Document, 21).status = "PENDING"
                db.commit()
            return answer
        with patch.object(vector_store, "read_indexed_page", side_effect=raced):
            response = self.get()
        self.assertEqual(response.status_code, 409)
        self.assertNotIn("<b>One</b>", response.text)
