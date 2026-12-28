"""Verify PDF extraction, persistence, and status against synthetic original pages."""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.api.documents import list_documents
from app.db.models import Course, CourseMember, Document, DocumentPdfCoverage
from app.schemas.document import DocumentOut
from app.services import ingest_service as worker


def write_pdf(path, pages):
    writer = PdfWriter()
    for text in pages:
        page = writer.add_blank_page(width=100, height=100)
        if text:
            name = NameObject
            page[name("/Resources")] = DictionaryObject({
                name("/Font"): DictionaryObject({
                    name("/F1"): DictionaryObject({
                        name("/Type"): name("/Font"), name("/Subtype"): name("/Type1"),
                        name("/BaseFont"): name("/Helvetica"),
                    }),
                }),
            })
            stream = DecodedStreamObject()
            stream.set_data(f"BT /F1 12 Tf 10 10 Td ({text}) Tj ET".encode("ascii"))
            page[name("/Contents")] = stream
    writer.write(path)


class PdfCoverageTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "fixture.pdf"
        self.engine = create_engine(f"sqlite:///{tmp.name}/fixture.sqlite")
        self.addCleanup(self.engine.dispose)
        Course.__table__.create(self.engine)
        CourseMember.__table__.create(self.engine)
        Document.__table__.create(self.engine)
        self.sessions = sessionmaker(bind=self.engine)
        with self.sessions() as db:
            db.add(Course(id=1, owner_id=3, name="Fixture"))
            db.add(Document(id=1, course_id=1, filename="fixture.pdf", file_type="pdf",
                            md5="0"*32, storage_path=str(self.path), created_by=3, status="SUCCESS"))
            db.commit()
        # Mimic app startup creating just the new table beside the older document table.
        DocumentPdfCoverage.__table__.create(self.engine, checkfirst=True)
        DocumentPdfCoverage.__table__.create(self.engine, checkfirst=True)

    def status(self):
        with self.sessions() as db:
            docs = list_documents(1, db, SimpleNamespace(id=3, role="TEACHER"))
            return DocumentOut.model_validate(docs[0]).model_dump(mode="json")

    def queue(self, file_type="pdf"):
        with self.sessions() as db:
            doc = db.get(Document, 1)
            doc.file_type = file_type
            doc.status = "PENDING"
            db.commit()

    async def ingest(self, side_effect=None):
        embed = AsyncMock(side_effect=side_effect, return_value=[[0.1], [0.2]])
        with (
            patch.object(worker, "SessionLocal", self.sessions),
            patch.object(worker.embedding_service, "aembed_texts", embed),
            patch.object(worker.vector_store, "delete_document"),
            patch.object(worker.vector_store, "add_chunks") as add,
            patch.object(worker.cache_service, "invalidate_course", AsyncMock()),
        ):
            await worker.process_document(1)
        return add.call_args.args[3]

    async def test_legacy_partial_then_reindex_complete_uses_original_numbers(self):
        self.assertIsNone(self.status()["pdf_coverage"])
        self.queue()
        write_pdf(self.path, ["Page one", "", "Page three"])
        chunks = await self.ingest()
        self.assertEqual([c["page"] for c in chunks], [1, 3])
        self.assertEqual(self.status()["pdf_coverage"], {
            "total_pages": 3, "indexed_pages": 2, "skipped_ranges": [[2, 2]],
        })
        self.queue()
        self.assertIsNone(self.status()["pdf_coverage"])
        write_pdf(self.path, ["New page one", "New page two"])
        self.assertEqual([c["page"] for c in await self.ingest()], [1, 2])
        self.assertEqual(self.status()["pdf_coverage"], {
            "total_pages": 2, "indexed_pages": 2, "skipped_ranges": [],
        })

    async def test_no_text_or_failed_index_does_not_claim_coverage(self):
        self.queue()
        write_pdf(self.path, ["", ""])
        with self.assertRaisesRegex(worker.IngestError, "没有解析出可用文本"):
            await self.ingest()
        self.assertEqual(self.status()["status"], "FAILED")
        self.assertIsNone(self.status()["pdf_coverage"])
        self.queue()
        write_pdf(self.path, ["Indexing aborts"])
        with self.assertRaises(worker.IngestError):
            await self.ingest(RuntimeError("fixture embedding failure"))
        self.assertIsNone(self.status()["pdf_coverage"])

    async def test_markdown_stays_out_of_pdf_coverage(self):
        self.queue("md")
        self.path.write_text("# Course notes", encoding="utf-8")
        await self.ingest()
        self.assertEqual(self.status()["status"], "SUCCESS")
        self.assertIsNone(self.status()["pdf_coverage"])


class PdfPreviewTest(unittest.IsolatedAsyncioTestCase):
    async def test_preview_uses_original_pages_and_does_not_submit_indexing(self):
        from io import BytesIO
        from types import SimpleNamespace

        from starlette.datastructures import UploadFile
        from unittest.mock import Mock
        from app.api import documents

        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "fixture.pdf"
            write_pdf(path, ["Page one", "", "Page three"])
            data = path.read_bytes()
            db = Mock()
            db.get.return_value = SimpleNamespace(owner_id=7)
            with (
                patch.object(documents, "save_upload") as save,
                patch.object(documents.mq_service, "publish_document_task") as publish,
                patch.object(worker.embedding_service, "aembed_texts") as embed,
            ):
                got = await documents.preview_pdf_upload(1, UploadFile(BytesIO(data), filename="fixture.pdf"),
                                                         db, SimpleNamespace(id=7, role="TEACHER"))
            self.assertEqual(got, {"total_pages": 3, "text_pages": 2, "skipped_ranges": [[2, 2]]})
            self.assertEqual([c["page"] for c in worker.extract_chunks(path, "pdf")], [1, 3])
            for mock in (save, publish, embed, db.add, db.commit, db.query):
                mock.assert_not_called()
            write_pdf(path, ["", ""])
            self.assertEqual(worker.preview_pdf(path.read_bytes(), 100),
                             {"total_pages": 2, "text_pages": 0, "skipped_ranges": [[1, 2]]})
            with self.assertRaisesRegex(worker.PdfPreviewLimit, "最多支持 1 页"):
                worker.preview_pdf(data, 1)

    async def test_preview_rejects_wrong_owner_wrong_type_large_empty_and_corrupt(self):
        from io import BytesIO
        from types import SimpleNamespace
        from unittest.mock import Mock

        from fastapi import HTTPException
        from starlette.datastructures import UploadFile
        from app.api import documents

        db = Mock()
        db.get.return_value = SimpleNamespace(owner_id=7)
        teacher = SimpleNamespace(id=7, role="TEACHER")
        cases = [
            (UploadFile(BytesIO(b""), filename="x.pdf"), SimpleNamespace(id=8, role="TEACHER"), 403),
            (UploadFile(BytesIO(b"foo"), filename="x.md"), teacher, 400),
            (UploadFile(BytesIO(b"foo"), filename="x.pdf", size=99*1024*1024), teacher, 413),
            (UploadFile(BytesIO(b""), filename="x.pdf"), teacher, 400),
            (UploadFile(BytesIO(b"this is not a PDF"), filename="x.pdf"), teacher, 422),
        ]
        for file, user, expected in cases:
            with self.assertRaises(HTTPException) as error:
                await documents.preview_pdf_upload(1, file, db, user)
            self.assertEqual(error.exception.status_code, expected)
            await file.close()
        db.add.assert_not_called()
        db.commit.assert_not_called()
