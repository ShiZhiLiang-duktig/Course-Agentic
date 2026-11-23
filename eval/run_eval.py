"""检索阶段的前若干条命中率评测。

用法：
    执行本脚本并传入问题集文件与前若干条数量参数。
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.core.config import settings
from app.services import vector_store
from app.services.embedding_service import embedding_service


def main() -> None:
    """比较检索文档标识与期望标识，统计命中率。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", default="eval/questions.example.jsonl")
    parser.add_argument("--top-k", type=int, default=settings.top_k)
    args = parser.parse_args()

    lines = Path(args.file).read_text(encoding="utf-8").splitlines()
    cases = [json.loads(line) for line in lines if line.strip()]
    if not cases:
        print("评测集为空")
        return

    hit = 0
    for case in cases:
        question = case["question"]
        course_id = int(case["course_id"])
        expected = {int(x) for x in case.get("expected_document_ids", [])}
        vector = embedding_service.embed_texts([question])[0]
        items = vector_store.query(course_id, vector, args.top_k)
        got = {int(item["metadata"].get("document_id", -1)) for item in items}
        # 只要期望文档中任意一个出现在前若干条结果中，就视为命中。
        ok = bool(expected & got)
        hit += 1 if ok else 0
        print(f"[{'HIT' if ok else 'MISS'}] {question} -> {sorted(got)}")

    print(f"\nRecall@{args.top_k}: {hit}/{len(cases)} = {hit / len(cases):.2%}")


if __name__ == "__main__":
    main()
