"""使用逐行问题集评测运行中的智能体接口。

每行输入支持问题、课程标识和期望文档标识等字段。

用法：
    执行本脚本并传入问题集文件。
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
from pathlib import Path
from typing import Any

import httpx


def parse_sse_block(lines: list[str]) -> tuple[str, Any] | None:
    """解析流式响应迭代中累计的一条事件块。"""
    event = "message"
    data_lines: list[str] = []
    for line in lines:
        if line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data_lines.append(line[5:].strip())
    if not data_lines:
        return None
    try:
        return event, json.loads("\n".join(data_lines))
    except json.JSONDecodeError:
        return None


def ask_agent(
    client: httpx.Client,
    base_url: str,
    token: str,
    case: dict[str, Any],
    timeout: float,
) -> dict[str, Any]:
    """提问一次，并收集回答、引用、重试和指标。"""
    answer_parts: list[str] = []
    sources: list[dict[str, Any]] = []
    retries = 0
    latency_ms = 0
    events: list[str] = []
    payload = {
        "course_id": int(case["course_id"]),
        "question": str(case["question"]),
    }
    headers = {"Authorization": f"Bearer {token}"}
    buffer: list[str] = []
    with client.stream(
        "POST",
        f"{base_url.rstrip('/')}/api/chat/stream",
        json=payload,
        headers=headers,
        timeout=timeout,
    ) as response:
        response.raise_for_status()
        for line in response.iter_lines():
            if line == "":
                parsed = parse_sse_block(buffer)
                buffer.clear()
                if parsed is None:
                    continue
                event, data = parsed
                events.append(event)
                if event == "token":
                    answer_parts.append(str(data.get("content", "")))
                elif event == "sources":
                    sources = data if isinstance(data, list) else []
                elif event == "reflection":
                    # 保留轨迹中观察到的最大重试次数。
                    retries = max(retries, int(data.get("retry", 0)))
                elif event == "done":
                    latency_ms = int(data.get("latency_ms", 0))
                    retries = int(data.get("retry_count", retries))
                elif event == "error":
                    raise RuntimeError(str(data.get("message", "Agent API error")))
            else:
                buffer.append(line)

    answer = "".join(answer_parts).strip()
    cited = {int(value) for value in re.findall(r"\[(\d+)\]", answer)}
    expected_docs = {int(value) for value in case.get("expected_document_ids", [])}
    source_docs = {
        int(source["document_id"])
        for source in sources
        if source.get("document_id") is not None
    }
    # 只有指向已返回来源序号的引用才视为有效。
    valid_citations = {value for value in cited if 1 <= value <= len(sources)}
    return {
        "question": case["question"],
        "answer": answer,
        "sources": sources,
        "events": events,
        "retry_count": retries,
        "latency_ms": latency_ms,
        "retrieval_hit": bool(expected_docs & source_docs) if expected_docs else None,
        "has_citation": bool(cited),
        "valid_citation_ratio": (
            len(valid_citations) / len(cited) if cited else 0.0
        ),
        "refused": "资料中没有找到" in answer,
    }


def main() -> None:
    """登录后运行问题集，输出汇总指标并保存详细结果。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", default="eval/agent_questions.example.jsonl")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--username", default="student")
    parser.add_argument("--password", default="123456")
    parser.add_argument("--timeout", type=float, default=180.0)
    args = parser.parse_args()

    cases = [
        json.loads(line)
        for line in Path(args.file).read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if not cases:
        print("评测集为空")
        return

    with httpx.Client() as client:
        login = client.post(
            f"{args.base_url.rstrip('/')}/api/auth/login",
            json={"username": args.username, "password": args.password},
            timeout=30,
        )
        login.raise_for_status()
        token = login.json()["access_token"]

        results: list[dict[str, Any]] = []
        for case in cases:
            result = ask_agent(client, args.base_url, token, case, args.timeout)
            results.append(result)
            hit = result["retrieval_hit"]
            hit_label = "N/A" if hit is None else ("HIT" if hit else "MISS")
            print(
                f"[{hit_label}] retry={result['retry_count']} "
                f"citations={result['valid_citation_ratio']:.0%} "
                f"{result['question']}"
            )

    hit_cases = [item for item in results if item["retrieval_hit"] is not None]
    retrieval_hits = sum(1 for item in hit_cases if item["retrieval_hit"])
    answered = [item for item in results if not item["refused"]]
    citation_rate = (
        sum(1 for item in answered if item["has_citation"]) / len(answered)
        if answered
        else 0.0
    )
    valid_citation_ratio = (
        statistics.mean(item["valid_citation_ratio"] for item in answered)
        if answered
        else 0.0
    )
    print("\n=== Agent Evaluation ===")
    if hit_cases:
        print(
            f"Retrieval hit: {retrieval_hits}/{len(hit_cases)} "
            f"= {retrieval_hits / len(hit_cases):.2%}"
        )
    print(f"Citation rate: {citation_rate:.2%}")
    print(f"Mean valid-citation ratio: {valid_citation_ratio:.2%}")
    print(f"Refusal rate: {1 - len(answered) / len(results):.2%}")
    print(f"Average retries: {statistics.mean(item['retry_count'] for item in results):.2f}")
    print(f"Average latency: {statistics.mean(item['latency_ms'] for item in results):.0f} ms")

    output = Path(args.file).with_suffix(".results.json")
    output.write_text(
        json.dumps(results, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"Details: {output}")


if __name__ == "__main__":
    main()
