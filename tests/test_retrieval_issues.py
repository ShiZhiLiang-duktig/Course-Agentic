"""Privacy, authorization and idempotency through real HTTP and isolated relational fixtures."""
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from tempfile import TemporaryDirectory
from threading import Barrier
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import Session

from app.api import chat, feedback, retrieval_issues
from app.core.security import create_access_token
from app.db.models import CourseMember, QARecord, RetrievalIssueReport
from app.db.session import Base, get_db
from test_course_roster import fixture_database

QA_ID = 9007199254740993
PAYLOAD = {"category": "WRONG_CITATION", "description": "请核对第三页", "confirmed": True}


def issue_fixture(engine):
    fixture_database(engine)
    with Session(engine) as db:
        db.add_all([
            CourseMember(course_id=11, user_id=2, role="STUDENT"),
            CourseMember(course_id=11, user_id=6, role="STUDENT"),
            CourseMember(course_id=12, user_id=6, role="STUDENT"),
            QARecord(id=QA_ID, user_id=2, course_id=11, session_id="private-session",
                     question="private question", rewritten_question="private rewritten question",
                     answer="private answer", sources_json=[
                         {"filename": "private-hidden.pdf", "page": 8, "document_id": 41, "score": .9},
                         {"filename": "selected.pdf", "page": 3, "internal": "private-metadata"},
                     ]),
            QARecord(id=QA_ID-1, user_id=2, course_id=11, session_id="private-session",
                     question="second private question", answer="second private answer", sources_json=[]),
            QARecord(id=QA_ID+1, user_id=6, course_id=12, session_id="other-private-session",
                     question="other question", answer="other private answer"),
            QARecord(id=QA_ID+2, user_id=2, course_id=11, session_id="private-session",
                     question="third private question", answer="third private answer", sources_json=[
                         {"filename": "third hidden.pdf", "page": 8},
                         {"filename": "third selected.pdf", "page": 3, "extra": "private-third-metadata"},
                     ]),

        ])
        db.commit()
    RetrievalIssueReport.__table__.create(engine)

class RetrievalIssueTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{tmp.name}/issue.sqlite")
        self.addCleanup(self.engine.dispose)
        issue_fixture(self.engine)
        app = FastAPI()
        for router in (retrieval_issues.router, chat.router, feedback.router):
            app.include_router(router)
        self.app = app
        self.app.dependency_overrides[get_db] = self.fixture_db
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def fixture_db(self):
        with Session(self.engine) as db:
            yield db

    def request(self, method, path, user, **kwargs):
        return self.client.request(method, path,
            headers={"Authorization": f"Bearer {create_access_token(user, 'ADMIN')}"}, **kwargs)

    def mine(self, method="GET", user=2, course=11, qa=QA_ID, **body):
        kwargs = {"json": {**PAYLOAD, **body}} if method == "POST" else {}
        return self.request(method, f"/api/courses/{course}/retrieval-issues/mine/{qa}", user, **kwargs)

    def queue(self, user=1, course=11, status="OPEN"):
        return self.request("GET", f"/api/courses/{course}/retrieval-issues?status={status}", user)

    def handled(self, id, user=1, course=11):
        return self.request("POST", f"/api/courses/{course}/retrieval-issues/{id}/handled", user)

    def test_default_private_opt_in_and_duplicate_snapshot(self):
        self.assertIsNone(self.mine().json())
        self.assertEqual(self.queue().json(), {"items": [], "has_more": False})
        created = self.mine("POST")
        self.assertEqual(created.status_code, 200)
        self.assertEqual(created.headers["Cache-Control"], "no-store")
        report = created.json()["report"]
        self.assertTrue(created.json()["created"])
        self.assertIsNone(report["shared_question"])
        self.assertIsNone(report["shared_source"])
        self.assertEqual(set(report), {"id", "category", "description", "shared_question",
                                       "shared_source", "status", "created_at", "handled_at"})
        queue = self.queue()
        self.assertEqual(queue.headers["Cache-Control"], "no-store")
        self.assertEqual(queue.json()["items"], [report])
        for sensitive in ("private question", "private answer", "private-session", "private-hidden.pdf",
                          "StudentExact", str(QA_ID), "qa_id", "reporter_id"):
            self.assertNotIn(sensitive, queue.text)
        # A lost response/retry, even with a different body, never changes the original snapshot.
        again = self.mine("POST", share_question=True, source_number=2, description="different")
        self.assertEqual(again.json(), {"created": False, "report": report})
        self.assertEqual(self.mine().json(), report)
        self.assertEqual(self.request("GET", f"/api/qa/{QA_ID}", 1).status_code, 404)
        self.assertEqual(self.request("POST", "/api/courses/11/qa-history/search", 1, json={}).json()["items"], [])

    def test_only_deliberately_selected_source_and_question_are_shared(self):
        response = self.mine("POST", share_question=True, source_number=2)
        self.assertEqual(response.status_code, 200)
        report = response.json()["report"]
        self.assertEqual(report["shared_question"], "private question")
        self.assertEqual(report["shared_source"], {"number": 2, "filename": "selected.pdf", "page": 3})
        for hidden in ("private answer", "private-hidden.pdf", "private rewritten question", "private-metadata",
                       "document_id", "score", "private-session"):
            self.assertNotIn(hidden, self.queue().text)

    def test_permission_boundaries_and_revoked_membership(self):
        for user in (1, 3, 4, 7):
            self.assertEqual(self.mine("POST", user=user).status_code, 403)
        for user in (2, 3, 6, 7):
            self.assertEqual(self.queue(user=user).status_code, 403)
        self.assertEqual(self.mine(user=6).status_code, 404)  # other student in same course
        self.assertEqual(self.mine("POST", user=6).status_code, 404)
        self.assertEqual(self.mine(course=12).status_code, 403)
        self.assertEqual(self.mine("POST", user=6, course=11, qa=QA_ID+1).status_code, 404)
        report = self.mine("POST").json()["report"]
        self.assertEqual(self.queue(user=4).json()["items"], [report])
        self.assertEqual(self.queue(user=3, course=12).json()["items"], [])
        self.assertEqual(self.handled(report["id"], user=3, course=12).status_code, 404)
        self.assertEqual(self.handled(report["id"], user=7).status_code, 403)
        with Session(self.engine) as db:
            db.query(CourseMember).filter_by(course_id=11, user_id=2).delete()
            db.commit()
        self.assertEqual(self.mine().status_code, 403)
        self.assertEqual(self.mine("POST").status_code, 403)
        self.assertEqual(self.queue().json()["items"], [report])  # explicit shared snapshot remains
        self.assertEqual(self.client.get("/api/courses/11/retrieval-issues").status_code, 401)

    def test_validation_and_user_report_without_sources(self):
        for body in ({"confirmed": False}, {"confirmed": 1}, {"description": "  "}, {"description": "x"*501},
                     {"source_number": 0}, {"source_number": 3}, {"source_number": True},
                     {"category": "BAD"}, {"answer": "non-consented"}, {"reporter_id": 1}):
            self.assertEqual(self.mine("POST", **body).status_code, 422, body)
        for identifier in ("0", "01", "9007199254740994", "9999999999999999999"):
            self.assertIn(self.mine(qa=identifier).status_code, (404, 422))
        self.assertEqual(self.queue().json()["items"], [])
        result = self.mine("POST", qa=QA_ID-1, category="MISSING_SOURCE")
        self.assertEqual(result.status_code, 200)
        self.assertIsNone(result.json()["report"]["shared_source"])

    def test_handling_status_is_durable_and_idempotent(self):
        report = self.mine("POST").json()["report"]
        handled = self.handled(report["id"]).json()
        self.assertEqual(handled["status"], "HANDLED")
        self.assertIsNotNone(handled["handled_at"])
        self.assertEqual(self.handled(report["id"], user=4).json(), handled)
        self.assertEqual(self.mine().json(), handled)
        self.assertEqual(self.queue().json()["items"], [])
        self.assertEqual(self.queue(status="HANDLED").json()["items"], [handled])
        with Session(self.engine) as db:
            self.assertEqual(db.get(QARecord, QA_ID).answer, "private answer")

    def test_bounded_oldest_first_queue_and_startup_table_addition(self):
        with Session(self.engine) as db:
            for i in range(51):
                db.add(RetrievalIssueReport(id=str(uuid4()), course_id=11, qa_id=i+100, reporter_id=2,
                    category="OTHER", description=f"report {i}", status="OPEN",
                    created_at=datetime(2026, 12, 1) + timedelta(minutes=i)))
            db.commit()
        result = self.queue().json()
        self.assertEqual(len(result["items"]), 50)
        self.assertTrue(result["has_more"])
        self.assertEqual(result["items"][0]["description"], "report 0")
        self.handled(result["items"][0]["id"])
        result = self.queue().json()
        self.assertFalse(result["has_more"])
        self.assertEqual(result["items"][-1]["description"], "report 50")
        with TemporaryDirectory() as tmp:
            prior = create_engine(f"sqlite:///{tmp}/previous.sqlite")
            try:
                fixture_database(prior)
                self.assertNotIn("retrieval_issue_report", inspect(prior).get_table_names())
                Base.metadata.create_all(prior)
                self.assertIn("retrieval_issue_report", inspect(prior).get_table_names())
                with Session(prior) as db:
                    self.assertEqual(db.get(QARecord, 1).question, "private fixture question")
            finally:
                prior.dispose()

    def test_concurrent_duplicate_commit_does_not_make_two_reports(self):
        barrier = Barrier(2)
        class ConcurrentSession(Session):
            def commit(self):
                if any(isinstance(item, RetrievalIssueReport) for item in self.new):
                    barrier.wait(timeout=10)
                return super().commit()
        def fixture_db():
            with ConcurrentSession(self.engine) as db:
                yield db
        self.app.dependency_overrides[get_db] = fixture_db
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(lambda _: self.mine("POST"), range(2)))
        self.assertEqual([r.status_code for r in replies], [200, 200])
        self.assertEqual(sorted(r.json()["created"] for r in replies), [False, True])
        self.assertEqual(replies[0].json()["report"], replies[1].json()["report"])
