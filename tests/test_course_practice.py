"""Course practice authorization, durable publication and cursor behavior on isolated SQL."""
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from tempfile import TemporaryDirectory
from threading import Barrier
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import Session

from app.api import chat, course_practice, retrieval_issues
from app.core.security import create_access_token
from app.db.models import CoursePractice, CourseCorrection, CourseMember, QARecord, RetrievalIssueReport
from app.db.session import Base, get_db
from test_course_roster import fixture_database


def practice_fixture(engine):
    fixture_database(engine)  # demo membership disabled while seeding
    with Session(engine) as db:
        db.add_all([
            CourseMember(course_id=11, user_id=2, role="STUDENT"),
            CourseMember(course_id=12, user_id=6, role="STUDENT"),
        ])
        db.commit()
    CourseCorrection.__table__.create(engine)
    CoursePractice.__table__.create(engine)
    RetrievalIssueReport.__table__.create(engine)


class CoursePracticeTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.engine = create_engine(f"sqlite:///{tmp.name}/practice.sqlite")
        self.addCleanup(self.engine.dispose)
        practice_fixture(self.engine)
        app = FastAPI()
        for router in (course_practice.router, chat.router, retrieval_issues.router):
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

    def publish(self, user=1, course=11, request_id=None, **fields):
        return self.request("POST", f"/api/courses/{course}/practice", user, json={
            "request_id": request_id or str(uuid4()), "title": "示例练习", "question": "题目 A？", "reference_answer": "请以公式 B 为准。",
            "confirmed": True, **fields,
        })

    def list(self, user=2, course=11, before=None):
        return self.request("GET", f"/api/courses/{course}/practice" + (f"?before_id={before}" if before else ""), user)

    def withdraw(self, identifier, user=1, course=11):
        return self.request("POST", f"/api/courses/{course}/practice/{identifier}/withdraw", user)

    def test_standalone_practice_visible_to_member_without_any_report(self):
        self.assertEqual(self.list().json(), {"items": [], "next_before_id": None})
        result = self.publish(title=" <b>第 3 章 </b> ", question=" 请计算 A ", reference_answer=" 第一行\n第二行 ")
        self.assertEqual(result.status_code, 200)
        self.assertTrue(result.json()["created"])
        self.assertEqual(result.headers["Cache-Control"], "no-store")
        practice = result.json()["practice"]
        self.assertEqual(set(practice), {"id", "title", "question", "reference_answer", "published_at", "withdrawn_at"})
        self.assertEqual(practice["title"], "<b>第 3 章 </b>")
        self.assertEqual(practice["reference_answer"], "第一行\n第二行")
        self.assertEqual(practice["question"], "请计算 A")
        self.assertTrue(practice["published_at"].endswith("Z"))
        self.assertIsNone(practice["withdrawn_at"])
        self.assertEqual(self.list().headers["Cache-Control"], "no-store")
        self.assertEqual(self.list().json()["items"], [practice])
        self.assertEqual(self.list(user=1).json()["items"], [practice])
        self.assertEqual(self.list(user=7).json()["items"], [practice])  # collaborating teacher reads
        self.assertEqual(self.list(user=4).json()["items"], [practice])  # admin reads
        self.assertEqual(self.list(user=6, course=12).json()["items"], [])
        self.assertEqual(self.request("POST", f"/api/courses/11/practice/{practice['id']}/complete", 2, json={"completed":True}).status_code,404)
        with Session(self.engine) as db:
            self.assertEqual(db.query(RetrievalIssueReport).count(), 0)
            self.assertEqual(db.query(CourseCorrection).count(), 0)
            self.assertEqual(db.get(QARecord, 1).answer, "private fixture answer")
        # New member sees the currently published practice as well.
        with Session(self.engine) as db:
            db.add(CourseMember(course_id=11, user_id=5, role="STUDENT"))
            db.commit()
        self.assertEqual(self.list(user=5).json()["items"], [practice])

    def test_course_read_and_owner_admin_write_boundaries(self):
        for user in (3, 5, 6):
            self.assertEqual(self.list(user=user).status_code, 403)
        for user in (2, 3, 5, 6, 7):
            self.assertEqual(self.publish(user=user).status_code, 403)
        self.assertEqual(self.client.get("/api/courses/11/practice").status_code, 401)
        result = self.publish(user=4)
        self.assertEqual(result.status_code, 200)
        identifier = result.json()["practice"]["id"]
        for user in (2, 3, 5, 6, 7):
            self.assertEqual(self.withdraw(identifier,user=user).status_code, 403)
        self.assertEqual(self.withdraw(identifier,user=3,course=12).status_code,404)
        self.assertEqual(self.list(user=6,course=12,before=identifier).status_code,422)
        with Session(self.engine) as db:
            db.query(CourseMember).filter_by(course_id=11,user_id=2).delete()
            db.commit()
        self.assertEqual(self.list().status_code,403)
        self.assertEqual(self.withdraw(identifier,user=4).status_code,200)

    def test_explicit_confirmation_validated_and_duplicate_snapshot_immutable(self):
        for payload in ({"confirmed": False},{"confirmed":1},{"title":" "},{"question":"\n"},{"reference_answer":" "},
                        {"title":"x"*101},{"question":"x"*1001},{"reference_answer":"x"*2001},{"qa_id":"1"},{"reporter_id":2},
                        {"request_id":"wrong"}):
            self.assertEqual(self.publish(**payload).status_code,422,payload)
        self.assertEqual(self.list().json()["items"],[])
        request_id=str(uuid4())
        result=self.publish(request_id=request_id).json()
        again=self.publish(request_id=request_id).json()
        self.assertEqual(again,{"created":False,"practice":result["practice"]})
        self.assertEqual(self.publish(request_id=request_id,title=" changed ").status_code,409)
        self.assertEqual(self.publish(request_id=request_id,question="changed").status_code,409)
        self.assertEqual(self.publish(request_id=request_id,reference_answer="changed").status_code,409)
        self.assertEqual(self.publish(user=4,request_id=request_id).status_code,409)
        self.assertEqual(self.publish(user=3,course=12,request_id=request_id).status_code,409)
        self.assertEqual(len(self.list().json()["items"]),1)

    def test_withdraw_is_idempotent_and_duplicate_publish_never_restores(self):
        request_id=str(uuid4())
        self.publish(request_id=request_id)
        removed=self.withdraw(request_id).json()
        self.assertIsNotNone(removed["withdrawn_at"])
        self.assertEqual(self.withdraw(request_id).json(),removed)
        self.assertEqual(self.publish(request_id=request_id).json(),{"created":False,"practice":removed})
        self.assertEqual(self.list().json(),{"items":[],"next_before_id":None})
        # An intentional new publication is a separate record.
        new=self.publish().json()
        self.assertTrue(new["created"])
        self.assertNotEqual(new["practice"]["id"],request_id)

    def test_keyset_pagination_even_when_cursor_is_withdrawn_same_timestamp(self):
        stamp=datetime(2026,12,29,3)
        with Session(self.engine) as db:
            for i in range(45):
                db.add(CoursePractice(id=f"00000000-0000-0000-0000-{i:012d}",course_id=11,
                    publisher_id=1,title=f"item {i}",question="query",reference_answer="text",published_at=stamp))
            db.commit()
        first=self.list().json()
        self.assertEqual(len(first["items"]),20)
        self.assertEqual(first["items"][0]["title"],"item 44")
        self.assertEqual(first["items"][-1]["title"],"item 25")
        self.withdraw(first["next_before_id"])
        second=self.list(before=first["next_before_id"]).json()
        self.assertEqual(len(second["items"]),20)
        self.assertEqual(second["items"][0]["title"],"item 24")
        third=self.list(before=second["next_before_id"]).json()
        self.assertEqual(len(third["items"]),5)
        self.assertIsNone(third["next_before_id"])
        self.assertEqual(self.list(before=str(uuid4())).status_code,422)
        self.assertEqual(len(self.list().json()["items"]),20)

    def test_create_all_adds_table_without_modifying_old_rows(self):
        with TemporaryDirectory() as tmp:
            old=create_engine(f"sqlite:///{tmp}/old.sqlite")
            try:
                fixture_database(old)
                self.assertNotIn("course_practice",inspect(old).get_table_names())
                Base.metadata.create_all(old)
                self.assertIn("course_practice",inspect(old).get_table_names())
                with Session(old) as db:
                    self.assertEqual(db.get(QARecord,1).answer,"private fixture answer")
                    self.assertEqual(db.query(CoursePractice).count(),0)
            finally:
                old.dispose()

    def test_concurrent_same_preview_is_single_publication(self):
        barrier=Barrier(2)
        class ConcurrentSession(Session):
            def commit(self):
                if any(isinstance(item,CoursePractice) for item in self.new):
                    barrier.wait(timeout=10)
                return super().commit()
        def fixture_db():
            with ConcurrentSession(self.engine) as db:
                yield db
        self.app.dependency_overrides[get_db]=fixture_db
        identifier=str(uuid4())
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(lambda _:self.publish(request_id=identifier),range(2)))
        self.assertEqual([r.status_code for r in results],[200,200])
        self.assertEqual(sorted(r.json()["created"] for r in results),[False,True])
        self.assertEqual(results[0].json()["practice"],results[1].json()["practice"])
        self.assertEqual(len(self.list().json()["items"]),1)

    def test_single_practice_read_is_independent_of_page_and_currently_authorized(self):
        stamp=datetime(2026,12,31,3)
        with Session(self.engine) as db:
            for i in range(22):
                db.add(CoursePractice(id=f"00000000-0000-0000-0000-{i:012d}",course_id=11,
                    publisher_id=1,title=f"item {i}",question="query",reference_answer="text",published_at=stamp))
            db.commit()
        identifier="00000000-0000-0000-0000-000000000000"
        url=f"/api/courses/11/practice/{identifier}"
        self.assertNotIn(identifier, [item["id"] for item in self.list().json()["items"]])
        result=self.request("GET",url,2)
        self.assertEqual(result.status_code,200)
        self.assertEqual(result.headers["Cache-Control"],"no-store")
        self.assertEqual(result.json()["title"],"item 0")
        self.assertEqual(self.request("GET",url,7).json(),result.json())
        self.assertEqual(self.request("GET",url,3).status_code,403)
        self.assertEqual(self.client.get(url).status_code,401)
        self.assertEqual(self.request("GET","/api/courses/11/practice/wrong",2).status_code,422)
        self.assertEqual(self.request("GET","/api/courses/999/practice/"+identifier,2).status_code,404)
        foreign=self.request("GET",f"/api/courses/12/practice/{identifier}",6)
        unknown=self.request("GET",f"/api/courses/11/practice/{uuid4()}",2)
        self.withdraw(identifier)
        withdrawn=self.request("GET",url,2)
        for response in (foreign,unknown,withdrawn):
            self.assertEqual(response.status_code,404)
            self.assertEqual(response.headers["Cache-Control"],"no-store")
            self.assertEqual(response.json(),{"detail":{"code":"practice_unavailable"}})
        with Session(self.engine) as db:
            db.query(CourseMember).filter_by(course_id=11,user_id=2).delete()
            db.commit()
        self.assertEqual(self.request("GET",url,2).status_code,403)
