"""Real HTTP, isolated SQL database; no model, middleware service or real accounts."""
import unittest
from concurrent.futures import ThreadPoolExecutor
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import chat, courses, documents
from app.core.config import settings
from app.core.security import create_access_token
from app.db.models import Course, CourseMember, Document, DocumentPdfCoverage, QARecord, User
from app.db.seed import _backfill_members
from app.db.session import get_db


def fixture_database(engine):
    """SQLite uses INTEGER PRIMARY KEY to generate ids, unlike MySQL BIGINT."""
    for model in (Course, Document, DocumentPdfCoverage, QARecord):
        model.__table__.create(engine)
    with engine.begin() as conn:
        # Common MySQL collations compare usernames without case. Mirror that
        # in this SQLite fixture so exact-name validation is really exercised.
        conn.exec_driver_sql(
            "CREATE TABLE sys_user (id BIGINT PRIMARY KEY, username VARCHAR(50) COLLATE NOCASE UNIQUE NOT NULL,"
            " password_hash VARCHAR(100) NOT NULL, role VARCHAR(20) NOT NULL, created_at DATETIME NOT NULL)"
        )
        conn.exec_driver_sql(
            "CREATE TABLE course_member (id INTEGER PRIMARY KEY, course_id BIGINT NOT NULL,"
            " user_id BIGINT NOT NULL, role VARCHAR(20) NOT NULL, created_at DATETIME NOT NULL,"
            " CONSTRAINT uq_course_member UNIQUE (course_id, user_id))"
        )
    with Session(engine) as db:
        db.add_all([
            User(id=1, username="owner", role="TEACHER", password_hash="fixture-only"),
            User(id=2, username="StudentExact", role="STUDENT", password_hash="fixture-only"),
            User(id=3, username="outsider", role="TEACHER", password_hash="fixture-only"),
            User(id=4, username="admin", role="ADMIN", password_hash="fixture-only"),
            User(id=5, username="student", role="STUDENT", password_hash="fixture-only"),
            User(id=6, username="otherStudent", role="STUDENT", password_hash="fixture-only"),
            User(id=7, username="collaborator", role="TEACHER", password_hash="fixture-only"),
            User(id=8, username="studentWithRole", role="STUDENT", password_hash="fixture-only"),
            Course(id=11, name="Fixture A", owner_id=1),
            Course(id=12, name="Fixture B", owner_id=3),
            CourseMember(course_id=11, user_id=7, role="TEACHER"),
            CourseMember(course_id=11, user_id=8, role="TEACHER"),
            QARecord(id=1, user_id=2, course_id=11, session_id="expired",
                     question="private fixture question", answer="private fixture answer"),
        ])
        for i, course in ((21, 11), (22, 12)):
            db.add(Document(id=i, course_id=course, filename=f"Fixture-{course}.pdf",
                            file_type="pdf", size=10, chunk_count=2, md5="0"*32,
                            storage_path="fixture-only", created_by=1, status="SUCCESS"))
        db.commit()
        with patch.object(settings, "seed_demo_membership", False):
            _backfill_members(db)


class CourseRosterTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{tmp.name}/course.sqlite")
        self.addCleanup(self.engine.dispose)
        fixture_database(self.engine)
        app = FastAPI()
        for router in (courses.router, documents.router, chat.router):
            app.include_router(router)

        def fixture_db():
            with Session(self.engine) as db:
                yield db

        app.dependency_overrides[get_db] = fixture_db
        self.app = app
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def request(self, method, path, user, **kwargs):
        return self.client.request(method, path,
                                   headers={"Authorization": f"Bearer {create_access_token(user, 'ADMIN')}"},
                                   **kwargs)

    def list_ids(self, user):
        result = self.request("GET", "/api/courses", user)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.headers["Cache-Control"], "no-store")
        return [c["id"] for c in result.json()]

    def add(self, user=1, course=11, username="StudentExact", **extra):
        return self.request("POST", f"/api/courses/{course}/students", user,
                            json={"username": username, **extra})

    def test_enrollment_opens_only_target_course_docs_and_own_history(self):
        self.assertEqual(self.list_ids(2), [])
        self.assertEqual(self.list_ids(5), [])  # seed was disabled, including demo account
        self.assertEqual(self.list_ids(1), [11])
        self.assertEqual(self.list_ids(3), [12])
        self.assertEqual(self.list_ids(4), [11, 12])
        self.assertEqual(self.list_ids(7), [11])  # existing collaborator still reads
        self.assertEqual(self.request("GET", "/api/courses/11/students", 1).json(), [])
        self.assertEqual(self.request("GET", "/api/courses/11/documents", 2).status_code, 403)
        self.assertEqual(self.request("GET", "/api/documents/21", 2).status_code, 403)
        self.assertEqual(self.request("POST", "/api/courses/11/qa-history/search", 2,
                                      json={}).status_code, 403)
        added = self.add()
        self.assertEqual(added.status_code, 200)
        self.assertEqual(added.headers["Cache-Control"], "no-store")
        self.assertEqual(added.json(), {"username": "StudentExact", "added": True})
        roster = self.request("GET", "/api/courses/11/students", 1)
        self.assertEqual(roster.headers["Cache-Control"], "no-store")
        self.assertEqual(roster.json(), [{"username": "StudentExact"}])
        self.assertEqual(self.list_ids(2), [11])
        self.assertEqual(self.list_ids(6), [])
        self.assertEqual(self.request("GET", "/api/courses/11/documents", 2).json()[0]["id"], 21)
        self.assertEqual(self.request("GET", "/api/documents/21", 2).status_code, 200)
        self.assertEqual(self.request("GET", "/api/courses/12/documents", 2).status_code, 403)
        self.assertEqual(self.request("GET", "/api/documents/22", 2).status_code, 403)
        self.assertEqual(self.request("POST", "/api/courses/11/qa-history/search", 2,
                                      json={}).json()["items"][0]["question"], "private fixture question")
        self.assertEqual(self.request("POST", "/api/courses/11/qa-history/search", 1,
                                      json={}).json()["items"], [])
        self.assertEqual(self.add().json(), {"username": "StudentExact", "added": False})
        with Session(self.engine) as db:
            members = db.query(CourseMember).filter_by(course_id=11, user_id=2).all()
            self.assertEqual(len(members), 1)
            self.assertEqual(members[0].role, "STUDENT")

    def test_owner_admin_only_and_exact_existing_student(self):
        for user in (2, 3, 7, 8):
            self.assertEqual(self.request("GET", "/api/courses/11/students", user).status_code, 403)
            self.assertEqual(self.add(user=user).status_code, 403)
        self.assertEqual(self.client.get("/api/courses/11/students").status_code, 401)
        self.assertEqual(self.add(course=99).status_code, 404)
        with Session(self.engine) as db:
            self.assertEqual(db.query(User).filter_by(username="studentexact").one().username, "StudentExact")
        for username in ("studentexact", "StudentExact ", "Student", "owner", "admin", "missing"):
            self.assertEqual(self.add(username=username).status_code, 400, username)
        self.assertEqual(self.add(username="studentWithRole").status_code, 409)
        self.assertEqual(self.add(username="otherStudent", role="TEACHER").status_code, 422)
        self.assertEqual(self.add(username="").status_code, 422)
        self.assertEqual(self.add(username="x"*51).status_code, 422)
        self.assertEqual(self.add(user=4, course=12, username="otherStudent").status_code, 200)
        self.assertEqual(self.list_ids(6), [12])
        self.assertEqual(self.request("GET", "/api/courses/12/students", 3).json(),
                         [{"username": "otherStudent"}])
        self.assertEqual(self.request("GET", "/api/courses/11/students", 4).json(), [])
        with Session(self.engine) as db:
            self.assertEqual(db.query(CourseMember).filter_by(course_id=11, user_id=8).one().role, "TEACHER")

    def test_concurrent_duplicate_commit_is_idempotent(self):
        # Force both independent HTTP requests to reach insert before either commits,
        # so the unique index must reject one and the endpoint must recover it.
        barrier = Barrier(2)

        class ConcurrentSession(Session):
            def commit(self):
                if any(isinstance(item, CourseMember) for item in self.new):
                    barrier.wait(timeout=10)
                return super().commit()

        def fixture_db():
            with ConcurrentSession(self.engine) as db:
                yield db

        self.app.dependency_overrides[get_db] = fixture_db
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.add(), range(2)))
        self.assertEqual([response.status_code for response in results], [200, 200])
        self.assertEqual(sorted(response.json()["added"] for response in results), [False, True])
        with Session(self.engine) as db:
            self.assertEqual(db.query(CourseMember).filter_by(course_id=11, user_id=2).count(), 1)

    def test_nonowner_document_delete_denied_before_any_side_effect(self):
        with (
            patch.object(documents.vector_store, "delete_document") as vector,
            patch("pathlib.Path.unlink") as unlink,
            patch.object(documents.cache_service, "invalidate_course", AsyncMock()) as cache,
        ):
            self.assertEqual(self.request("DELETE", "/api/documents/22", 1).status_code, 403)
            self.assertEqual(self.request("DELETE", "/api/documents/21", 7).status_code, 403)
            self.assertEqual(self.request("DELETE", "/api/documents/21", 2).status_code, 403)
            vector.assert_not_called()
            unlink.assert_not_called()
            cache.assert_not_called()
            self.assertEqual(self.request("DELETE", "/api/documents/21", 1).status_code, 200)
            vector.assert_called_once_with(21)
            unlink.assert_called_once()
            cache.assert_awaited_once_with(11)
        with Session(self.engine) as db:
            self.assertIsNone(db.get(Document, 21))
            self.assertIsNotNone(db.get(Document, 22))

    def test_seed_enabled_keeps_local_demo_compatible(self):
        with Session(self.engine) as db, patch.object(settings, "seed_demo_membership", True):
            _backfill_members(db)
        self.assertEqual(self.list_ids(5), [11, 12])
        with Session(self.engine) as db, patch.object(settings, "seed_demo_membership", False):
            _backfill_members(db)
        self.assertEqual(self.list_ids(5), [11, 12])  # disabled does not revoke prior grants
