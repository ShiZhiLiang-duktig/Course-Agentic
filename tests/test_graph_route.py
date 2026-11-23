import unittest

from app.graph.workflow import (
    route_after_plan,
    route_after_reflect,
    route_after_validate,
)


class GraphRouteTests(unittest.TestCase):
    def test_route_generate_when_relevant(self):
        self.assertEqual(route_after_validate({"is_relevant": True}), "generate")

    def test_route_fallback_when_not_relevant(self):
        self.assertEqual(route_after_validate({"is_relevant": False}), "fallback")

    def test_route_execute_when_plan_exists(self):
        state = {"plan": [{"name": "search_course_materials"}]}
        self.assertEqual(route_after_plan(state), "execute_tools")

    def test_route_fallback_when_plan_empty(self):
        self.assertEqual(route_after_plan({"plan": []}), "fallback")

    def test_reflect_routes_to_generate_retry_and_fallback(self):
        self.assertEqual(
            route_after_reflect({"evidence_sufficient": True}),
            "generate",
        )
        self.assertEqual(
            route_after_reflect(
                {"evidence_sufficient": False, "should_retry": True}
            ),
            "plan",
        )
        self.assertEqual(
            route_after_reflect(
                {"evidence_sufficient": False, "should_retry": False}
            ),
            "fallback",
        )


if __name__ == "__main__":
    unittest.main()
