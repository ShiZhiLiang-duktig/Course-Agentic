"""Golden Query 检索评测：Recall@1 / Recall@5 / MRR + 字符 n-gram 基线对比。

用法：
    .venv/Scripts/python.exe eval/golden_eval.py <pdf_path>

数据说明：GOLDEN 中每条 = (问题, 答案关键词)。判定相关性时，检索出的切片
包含答案关键词即视为命中（关键词均为答案段的独有表述）。
"""
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.services.embedding_service import embedding_service  # noqa: E402
from app.services.ingest_service import extract_chunks  # noqa: E402

PDF = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if PDF is None or not PDF.exists():
    raise SystemExit("请传入 PDF 路径，例：python eval/golden_eval.py data/uploads/xxx.pdf")

# (问题, 答案关键词) —— 关键词为材料中答案段的独有表述
GOLDEN = [
    ("秒杀扣库存为什么用 Lua 脚本而不用分布式锁？", "锁竞争"),
    ("缓存击穿是什么？怎么解决？", "逻辑过期"),
    ("缓存穿透是什么？有哪些处理方案？", "布隆过滤器"),
    ("Redis 为什么这么快？", "IO 多路复用"),
    ("HashMap 为什么线程不安全？", "覆盖丢数据"),
    ("为什么 MySQL 索引底层用 B+ 树？", "矮胖"),
    ("什么是回表？怎么避免回表？", "二级索引拿主键"),
    ("ThreadLocal 使用不当会有什么问题？", "内存泄漏"),
    ("JWT 和 Session 的区别是什么？", "Session 状态在服务端"),
    ("网关透传用户信息有什么安全坑？", "外部传进来的同名"),
    ("消息队列怎么保证消息不丢失？", "手动 ACK"),
    ("订单超时未支付怎么自动关单？", "超时关单"),
    ("Agent 和普通 RAG 的区别是什么？", "查一次再答"),
    ("LangGraph 的 State 里存了哪些字段？", "用户原始问题"),
    ("怎么防止 Agent 死循环？终止条件有哪些？", "总耗时"),
    ("证据校验要检查哪几件事？", "覆盖度"),
    ("引用溯源是怎么实现的？", "标出出处"),
    ("SSE 和 WebSocket 有什么区别？为什么选 SSE？", "服务器单向推"),
    ("多轮会话记忆怎么存？怎么防止串会话？", "串会话"),
    ("意图识别是怎么实现的？", "枚举"),
]

TOP_K = 5


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def bigram_vec(text: str) -> Counter:
    text = re.sub(r"\s+", "", text)
    return Counter(text[i : i + 2] for i in range(len(text) - 1))


def bigram_cosine(a: Counter, b: Counter) -> float:
    common = set(a) & set(b)
    dot = sum(a[k] * b[k] for k in common)
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    return dot / (na * nb) if na and nb else 0.0


def metrics(ranked_keywords: list[list[bool]]) -> dict:
    """ranked_keywords[i] = 每个问题按相似度排序后 Top-N 切片是否命中的布尔列表。"""
    recall1 = sum(any(r[:1]) for r in ranked_keywords) / len(ranked_keywords)
    recall5 = sum(any(r[:TOP_K]) for r in ranked_keywords) / len(ranked_keywords)
    mrr = sum(
        1.0 / (r.index(True) + 1) if True in r else 0.0 for r in ranked_keywords
    ) / len(ranked_keywords)
    return {"recall@1": recall1, f"recall@{TOP_K}": recall5, "mrr": mrr}


def main() -> None:
    chunks = extract_chunks(PDF, "pdf")
    texts = [c["text"] for c in chunks]
    print(f"切片数：{len(texts)}，Golden Query：{len(GOLDEN)} 条")

    # 校验关键词确实存在于材料中
    for question, keyword in GOLDEN:
        hits = sum(1 for t in texts if keyword in t)
        if hits == 0:
            raise SystemExit(f"关键词不在材料中，请修正：{question} -> {keyword}")

    chunk_vecs = embedding_service.embed_texts(texts)
    query_vecs = embedding_service.embed_texts([q for q, _ in GOLDEN])
    chunk_bigrams = [bigram_vec(t) for t in texts]

    embed_ranks, base_ranks, detail = [], [], []
    for (question, keyword), qv in zip(GOLDEN, query_vecs):
        qb = bigram_vec(question)
        embed_order = sorted(
            range(len(texts)), key=lambda i: cosine(qv, chunk_vecs[i]), reverse=True
        )
        base_order = sorted(
            range(len(texts)),
            key=lambda i: bigram_cosine(qb, chunk_bigrams[i]),
            reverse=True,
        )
        embed_ranks.append([keyword in texts[i] for i in embed_order[:TOP_K]])
        base_ranks.append([keyword in texts[i] for i in base_order[:TOP_K]])
        first_hit = next(
            (i for i, ok in enumerate(embed_order, 1) if keyword in texts[i]), None
        )
        detail.append({"question": question, "keyword": keyword, "first_hit_rank": first_hit})

    result = {
        "chunks": len(texts),
        "golden_queries": len(GOLDEN),
        "top_k": TOP_K,
        "embedding": metrics(embed_ranks),
        "char_bigram_baseline": metrics(base_ranks),
        "detail": detail,
    }
    out = Path(__file__).with_name("golden_results.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    emb, base = result["embedding"], result["char_bigram_baseline"]
    print(f"\nEmbedding 检索 : Recall@1={emb['recall@1']:.2%}  Recall@{TOP_K}={emb[f'recall@{TOP_K}']:.2%}  MRR={emb['mrr']:.2%}")
    print(f"字符基线       : Recall@1={base['recall@1']:.2%}  Recall@{TOP_K}={base[f'recall@{TOP_K}']:.2%}  MRR={base['mrr']:.2%}")
    print(f"未命中 Top{TOP_K} 的题目：")
    for d, r in zip(detail, embed_ranks):
        if not any(r):
            print(f"  - {d['question']}（关键词：{d['keyword']}）")
    print(f"\n结果已写入 {out}")


if __name__ == "__main__":
    main()
