"""Read saved Q&A through an authenticated, course-scoped HTTP route."""
import unittest
from datetime import datetime
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api import chat
from app.core.security import create_access_token
from app.db.models import Course, CourseMember, QARecord, User
from app.db.session import get_db


class QAHistoryRouteTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        engine = create_engine(f"sqlite:///{tmp.name}/fixture.sqlite3")
        self.engine = engine
        self.addCleanup(engine.dispose)
        for model in (User, Course, CourseMember, QARecord):
            model.__table__.create(engine)
        with Session(engine) as db:
            db.add_all([
                User(id=7, username="student1", password_hash="fixture", role="STUDENT"),
                User(id=8, username="student2", password_hash="fixture", role="STUDENT"),
                User(id=9, username="teacher", password_hash="fixture", role="TEACHER"),
                User(id=10, username="admin", password_hash="fixture", role="ADMIN"),
                Course(id=1, name="Fixture A", owner_id=9),
                Course(id=2, name="Fixture B", owner_id=9),
                Course(id=3, name="Former course", owner_id=9),
                CourseMember(id=1, course_id=1, user_id=7),
                CourseMember(id=2, course_id=2, user_id=7),
                CourseMember(id=3, course_id=1, user_id=8),
            ])
            for n in range(1, 13):
                db.add(self.record(n, 7, 1, f"index {n}", f"saved answer {n}"))
            db.add_all([
                self.record(21, 8, 1, "other learner", "private other answer"),
                self.record(22, 7, 2, "other course", "private course answer"),
                self.record(23, 7, 3, "old course", "revoked course answer"),
                self.record(24, 9, 1, "teacher own", "teacher answer"),
                self.record(25, 10, 1, "admin own", "admin answer"),
                self.record(26, 7, 1, "100%_match", "literal match", [
                    {"filename": "slides.pdf", "page": 8, "score": .9, "private_metadata": "not exposed"},
                    "bad record",
                    {"filename": "notes.md", "page": True},
                ]),
                self.record(27, 7, 1, "100xxmatch", "not a wildcard match"),
            ])
            db.commit()

        app = FastAPI()
        app.include_router(chat.router)

        def fixture_db():
            with Session(engine) as db:
                yield db

        app.dependency_overrides[get_db] = fixture_db
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    @staticmethod
    def record(id, user, course, question, answer, sources=None):
        return QARecord(id=id, user_id=user, course_id=course, session_id="expired-session",
                        question=question, answer=answer, sources_json=sources,
                        created_at=datetime(2026, 12, 24, 1, 0))

    def search(self, user=7, course=1, **body):
        token = create_access_token(user, "STUDENT")  # token role does not determine server permissions
        return self.client.post(f"/api/courses/{course}/qa-history/search", json=body,
                                headers={"Authorization": f"Bearer {token}"})

    def test_bounded_page_and_personal_scope_without_session_cache_or_model(self):
        with (
            patch.object(chat.session_service, "get_history") as redis,
            patch.object(chat.cache_service, "get_hot") as cache,
            patch.object(chat.workflow, "astream_events") as model,
            patch.object(chat, "_persist_qa") as persist,
        ):
            first = self.search()
            self.assertEqual(first.status_code, 200)
            self.assertEqual(first.headers["cache-control"], "no-store")
            body = first.json()
            self.assertEqual([r["id"] for r in body["items"]], ["27", "26"] + [str(n) for n in range(12, 4, -1)])
            self.assertEqual(body["next_before_id"], "5")
            second = self.search(before_id=body["next_before_id"]).json()
            self.assertEqual([r["id"] for r in second["items"]], ["4", "3", "2", "1"])
            self.assertIsNone(second["next_before_id"])
            self.assertNotIn("other learner", str(body))
            self.assertNotIn("other course", str(body))
            self.assertEqual(self.search(course=2).json()["items"][0]["question"], "other course")
            for mock in (redis, cache, model, persist):
                mock.assert_not_called()
        with Session(self.engine) as db:
            self.assertEqual(db.query(QARecord).count(), 19)

    def test_literal_search_and_saved_source_positions(self):
        response = self.search(query="  %_  ")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(len(body["items"]), 1)
        item = body["items"][0]
        self.assertEqual(item["id"], "26")
        self.assertEqual(item["answer"], "literal match")
        self.assertEqual(item["sources"], [
            {"filename": "slides.pdf", "page": 8},
            {"filename": "未知来源", "page": None},
            {"filename": "notes.md", "page": None},
        ])
        self.assertTrue(item["created_at"].endswith("Z"))
        self.assertNotIn("private_metadata", str(item))
        self.assertEqual(self.search(query="nothing").json(), {"items": [], "next_before_id": None})
        self.assertEqual(self.search(query="' OR 1=1 --").json()["items"], [])

    def test_no_teacher_or_admin_override_and_revoked_membership(self):
        self.assertEqual(self.search(user=8).json()["items"][0]["question"], "other learner")
        self.assertEqual([r["question"] for r in self.search(user=9).json()["items"]], ["teacher own"])
        self.assertEqual([r["question"] for r in self.search(user=10).json()["items"]], ["admin own"])
        self.assertEqual(self.search(user=7, course=3).status_code, 403)
        self.assertEqual(self.search(user=8, course=2).status_code, 403)
        self.assertEqual(self.client.post("/api/courses/1/qa-history/search", json={}).status_code, 401)
        with Session(self.engine) as db:
            db.delete(db.get(CourseMember, 1))
            db.commit()
        self.assertEqual(self.search().status_code, 403)

    def test_reject_owner_selector_and_invalid_query_or_cursor(self):
        for body in ({"user_id": 8}, {"query": "x" * 201}, {"before_id": "0"},
                     {"before_id": "-1"}, {"before_id": "garbage"}, {"before_id": "9999999999999999999"}):
            with self.subTest(body=body):
                self.assertEqual(self.search(**body).status_code, 422)

    def test_bigint_cursor_remains_exact_beyond_javascript_integer_precision(self):
        with Session(self.engine) as db:
            db.add_all([
                self.record(9007199254740993, 7, 1, "large id", "later answer"),
                self.record(9007199254740992, 7, 1, "large id", "earlier answer"),
            ])
            db.commit()
        self.assertEqual(self.search(query="large id").json()["items"][0]["id"], "9007199254740993")
        page = self.search(query="large id", before_id="9007199254740993").json()
        self.assertEqual([r["id"] for r in page["items"]], ["9007199254740992"])
