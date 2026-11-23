import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from app.api import chat as chat_api
from app.core.config import settings
from app.graph.nodes import reflect_node
from app.graph.workflow import graph
from app.services import agent_tools, llm_service, rag_service


class AgentUnitTests(unittest.TestCase):
    def test_fallback_plan_for_document_catalog(self):
        plan = agent_tools.fallback_plan("这门课有哪些资料？")
        self.assertEqual(plan[0]["name"], "list_course_documents")

    def test_fallback_plan_for_question_search(self):
        plan = agent_tools.fallback_plan("什么是闭包？", retry_count=1, next_query="闭包 定义 示例")
        self.assertEqual(plan[0]["name"], "search_course_materials")
        self.assertEqual(plan[0]["arguments"]["query"], "闭包 定义 示例")

    def test_evidence_merge_deduplicates_and_sorts(self):
        first = [
            {
                "text": "old",
                "score": 0.4,
                "metadata": {"document_id": 1, "page": 2, "chunk_index": 3},
            },
            {
                "text": "other",
                "score": 0.7,
                "metadata": {"document_id": 2, "page": 1, "chunk_index": 0},
            },
        ]
        second = [
            {
                "text": "new",
                "score": 0.9,
                "metadata": {"document_id": 1, "page": 2, "chunk_index": 3},
            }
        ]
        merged = rag_service.merge_evidence(first, second)
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0]["text"], "new")

    def test_expand_query_changes_with_retry(self):
        first = rag_service.expand_query("解释状态机", 1)
        second = rag_service.expand_query("解释状态机", 2)
        self.assertNotEqual(first, second)
        self.assertIn("状态机", first)

    def test_intent_inference(self):
        self.assertEqual(llm_service.infer_intent(["list_course_documents"]), "catalog")
        self.assertEqual(llm_service.infer_intent(["search_course_materials"]), "qa")
        # 只读会话记忆不足以回答知识问题，仍按问答类走检索反思。
        self.assertEqual(llm_service.infer_intent(["get_session_memory"]), "qa")

    def test_tool_registry_exposes_exactly_three_tools(self):
        names = [spec["function"]["name"] for spec in agent_tools.TOOL_SPECS]
        self.assertEqual(
            names,
            ["search_course_materials", "list_course_documents", "get_session_memory"],
        )
        # 规格表与注册表必须一致，否则模型能看到的工具和能执行的工具会错位。
        self.assertEqual(set(names), set(agent_tools.TOOL_ARG_MODELS))

    def test_reflection_does_not_retry_catalog_without_documents(self):
        state = {
            "question": "这门课有哪些资料？",
            "intent": "catalog",
            "evidence": [],
            "observations": [
                {
                    "tool": "list_course_documents",
                    "ok": True,
                    "data": {"documents": [], "count": 0, "ready_count": 0},
                }
            ],
            "retry_count": 0,
            "max_retries": 2,
        }
        result = asyncio.run(reflect_node(state))
        # 元数据查询结果为空时重试没有意义，应直接进入兜底。
        self.assertFalse(result["should_retry"])
        self.assertFalse(result["evidence_sufficient"])

    def test_planner_can_be_disabled(self):
        original = settings.agent_planner_enabled
        settings.agent_planner_enabled = False
        try:
            result = asyncio.run(llm_service.plan_agent("什么是 Agent？", [], []))
        finally:
            settings.agent_planner_enabled = original
        self.assertEqual(result["source"], "fallback")
        self.assertEqual(result["tool_calls"][0]["name"], "search_course_materials")

    def test_reflection_retries_when_evidence_is_insufficient(self):
        state = {
            "question": "什么是闭包？",
            "intent": "qa",
            "evidence": [],
            "observations": [],
            "retry_count": 0,
            "max_retries": 2,
        }
        with patch.object(
            llm_service,
            "propose_retry_query",
            new=AsyncMock(return_value="闭包 定义 示例"),
        ):
            result = asyncio.run(reflect_node(state))
        self.assertTrue(result["should_retry"])
        self.assertEqual(result["retry_count"], 1)
        self.assertEqual(result["next_query"], "闭包 定义 示例")

    def test_reflection_stops_after_retry_budget(self):
        state = {
            "question": "什么是闭包？",
            "intent": "qa",
            "evidence": [],
            "observations": [],
            "retry_count": 2,
            "max_retries": 2,
        }
        result = asyncio.run(reflect_node(state))
        self.assertFalse(result["should_retry"])
        self.assertFalse(result["evidence_sufficient"])

    def test_unknown_tool_is_rejected(self):
        with self.assertRaises(ValueError):
            asyncio.run(agent_tools.execute_tool("run_shell", {}, 1))

    def test_agent_graph_generates_after_successful_tool_call(self):
        async def fake_plan(*args, **kwargs):
            return {
                "intent": "qa",
                "goal": args[0],
                "tool_calls": [
                    {
                        "id": "call_1",
                        "name": "search_course_materials",
                        "arguments": {"query": "闭包"},
                    }
                ],
                "summary": "检索课程资料",
                "source": "test",
            }

        async def fake_tool(*args, **kwargs):
            return {
                "tool": "search_course_materials",
                "arguments": {"query": "闭包"},
                "ok": True,
                "summary": "检索到 1 个片段",
                "data": {
                    "query": "闭包",
                    "items": [
                        {
                            "text": "闭包是函数和其词法环境的组合。",
                            "score": 0.91,
                            "metadata": {
                                "document_id": 1,
                                "filename": "课程.pdf",
                                "page": 3,
                                "chunk_index": 0,
                            },
                        }
                    ],
                },
                "error": None,
                "latency_ms": 3,
            }

        async def fake_stream(*args, **kwargs):
            yield "闭包是函数与其词法环境的组合。[1]"

        state = {
            "session_id": "s1",
            "user_id": 1,
            "course_id": 1,
            "question": "什么是闭包？",
            "history": [],
            "observations": [],
            "evidence": [],
            "agent_trace": [],
            "retry_count": 0,
            "max_retries": 2,
        }
        with (
            patch.object(llm_service, "plan_agent", new=AsyncMock(side_effect=fake_plan)),
            patch.object(agent_tools, "execute_tool", new=AsyncMock(side_effect=fake_tool)),
            patch.object(llm_service, "astream_answer", new=fake_stream),
        ):
            result = asyncio.run(graph.ainvoke(state))
        self.assertEqual(result["intent"], "qa")
        self.assertTrue(result["evidence_sufficient"])
        self.assertIn("闭包", result["answer"])
        self.assertEqual(result["sources"][0]["page"], 3)

    def test_agent_graph_falls_back_after_retry_budget(self):
        async def fake_plan(*args, **kwargs):
            return {
                "intent": "qa",
                "goal": args[0],
                "tool_calls": [
                    {
                        "id": f"call_{kwargs.get('retry_count', 0)}",
                        "name": "search_course_materials",
                        "arguments": {"query": "不存在的问题"},
                    }
                ],
                "summary": "检索课程资料",
                "source": "test",
            }

        async def fake_tool(*args, **kwargs):
            return {
                "tool": "search_course_materials",
                "arguments": {"query": "不存在的问题"},
                "ok": True,
                "summary": "检索到 0 个片段",
                "data": {"query": "不存在的问题", "items": []},
                "error": None,
                "latency_ms": 1,
            }

        state = {
            "session_id": "s2",
            "user_id": 1,
            "course_id": 1,
            "question": "不存在的问题",
            "history": [],
            "observations": [],
            "evidence": [],
            "agent_trace": [],
            "retry_count": 0,
            "max_retries": 1,
        }
        with (
            patch.object(llm_service, "plan_agent", new=AsyncMock(side_effect=fake_plan)),
            patch.object(agent_tools, "execute_tool", new=AsyncMock(side_effect=fake_tool)),
            patch.object(
                llm_service,
                "propose_retry_query",
                new=AsyncMock(return_value="不存在的问题 相关章节"),
            ),
        ):
            result = asyncio.run(graph.ainvoke(state))
        self.assertFalse(result["evidence_sufficient"])
        self.assertEqual(result["retry_count"], 1)
        self.assertIn("资料中没有找到", result["answer"])

    def test_live_stream_forwards_agent_events(self):
        async def fake_events(state):
            yield {
                "type": "plan",
                "intent": "qa",
                "steps": [{"name": "search_course_materials"}],
                "summary": "检索课程资料",
                "source": "test",
                "retry": 0,
            }
            yield {
                "type": "tool_result",
                "tool": "search_course_materials",
                "ok": True,
                "summary": "检索到 1 个片段",
                "latency_ms": 2,
                "call_id": "c1",
            }
            yield {
                "type": "reflection",
                "sufficient": True,
                "should_retry": False,
                "reason": "证据充分",
                "retry": 0,
                "next_query": "",
            }
            yield {"type": "token", "content": "回答"}
            yield {
                "type": "final",
                "state": {
                    "answer": "回答",
                    "sources": [],
                    "intent": "qa",
                    "retry_count": 0,
                    "plan_source": "test",
                },
            }

        async def collect():
            return [
                event
                async for event in chat_api._live_stream(
                    "s1", 1, 1, "问题", []
                )
            ]

        with (
            patch.object(chat_api.workflow, "astream_events", new=fake_events),
            patch.object(chat_api, "_persist_qa", return_value=8),
            patch.object(
                chat_api.session_service,
                "append_message",
                new=AsyncMock(),
            ),
            patch.object(
                chat_api.cache_service,
                "set_hot",
                new=AsyncMock(),
            ),
        ):
            events = asyncio.run(collect())
        joined = "".join(events)
        for event_name in ("meta", "plan", "tool_result", "reflection", "token", "done"):
            self.assertIn(f"event: {event_name}", joined)
        self.assertLess(joined.index("event: plan"), joined.index("event: token"))


if __name__ == "__main__":
    unittest.main()
