"""Retrieval and behaviour evaluation over eval/questions.json.

Reports recall@k and MRR for questions with known supporting passages, abstention accuracy
for adversarial questions whose answers are absent, and conflict detection for questions
where sources disagree.   Usage:  python app/evaluate.py [offline|claude]
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

from core import ForensicQuery
from store import Store

ROOT = Path(__file__).resolve().parent.parent


def run(mode: str = "offline", verbose: bool = True) -> dict:
    items = json.loads((ROOT / "eval" / "questions.json").read_text())
    fq = ForensicQuery(store=Store(Path(tempfile.mkdtemp()) / "r.json"))
    hits_at_k, rr, abst_ok, abst_n, conf_ok, conf_n, ans_ok, ans_n = 0, 0.0, 0, 0, 0, 0, 0, 0
    rows = []
    for it in items:
        r = fq.ask(it["q"], it["case"], [], mode=mode)
        ids = [h["chunk_id"] for h in r["retrieved"]]
        if it["expect"] == "abstain":
            abst_n += 1
            ok = r["status"] == "INSUFFICIENT"
            abst_ok += ok
        else:
            ranks = [ids.index(s) + 1 for s in it["support"] if s in ids]
            found = bool(ranks)
            hits_at_k += found
            rr += 1 / min(ranks) if ranks else 0
            if it["expect"] == "conflict":
                conf_n += 1
                ok = found and r["evidence_label"] == "conflicting evidence"
                conf_ok += ok
            else:
                ans_n += 1
                ok = found and r["status"] != "INSUFFICIENT"
                ans_ok += ok
        rows.append((ok, it["expect"], r["status"], r["evidence_label"], it["q"]))
    n_sup = ans_n + conf_n
    res = {"questions": len(items), "recall_at_10": round(hits_at_k / n_sup, 3), "mrr": round(rr / n_sup, 3),
           "answerable_ok": f"{ans_ok}/{ans_n}", "abstention_ok": f"{abst_ok}/{abst_n}", "conflict_ok": f"{conf_ok}/{conf_n}",
           "mode": mode, "embedder": fq.index.embedder.name}
    if verbose:
        for ok, exp, st, lab, q in rows:
            print(f"{'PASS' if ok else 'FAIL'}  {exp:<8} -> {st:<12} {lab:<22} {q}")
        print(json.dumps(res, indent=1))
    return res


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "offline")
