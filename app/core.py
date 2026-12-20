"""ForensicQuery application core: wires ingestion, retrieval, entities, timeline, answers, gaps, briefs."""
from __future__ import annotations

import json
import os
import time
from collections import Counter
from pathlib import Path

import answer as ans
import gaps as gapmod
from entities import Graph
from ingest import Corpus, ROOT
from retrieval import Index
from store import Store
from timeline import extract_events, to_json as event_json

LOG_DIR = Path(os.environ["FQ_DATA_DIR"]) / "logs" if os.environ.get("FQ_DATA_DIR") else ROOT / "logs"


class ForensicQuery:
    def __init__(self, cases_dir: Path | None = None, store: Store | None = None):
        self.corpus = Corpus(cases_dir) if cases_dir else Corpus()
        self.store = store or Store()
        self.rebuild()

    def rebuild(self) -> None:
        t0 = time.time()
        self.index = Index(self.corpus.chunks)
        self.graph = Graph(self.corpus.chunks)
        self.events = extract_events(self.corpus.chunks, self.corpus.docs, self.graph)
        self.built_ms = int((time.time() - t0) * 1000)

    # ------------------------------------------------------------------ helpers
    def case_year(self, case: str) -> int | None:
        years = Counter(e.date[:4] for e in self.events if e.case == case and e.date)
        return int(years.most_common(1)[0][0]) if years else None

    def _ai_budget_ok(self) -> bool:
        """Cap AI calls per hour per server process (FQ_AI_CALLS_PER_HOUR, default 60) to protect API credit."""
        limit = int(os.environ.get("FQ_AI_CALLS_PER_HOUR", "60"))
        now = time.time()
        self._ai_calls = [t for t in getattr(self, "_ai_calls", []) if now - t < 3600]
        if len(self._ai_calls) >= limit:
            return False
        self._ai_calls.append(now)
        return True

    def llm_available(self) -> bool:
        return ans._has_credentials()

    # ------------------------------------------------------------------ Q&A
    def ask(self, question: str, case: str, history: list[dict] | None = None, mode: str = "auto") -> dict:
        t0 = time.time()
        history = history or []
        docs_in_case = len(self.corpus.case_docs(case))

        if ans.SHOW_EVIDENCE.search(question) and history and history[-1].get("sources"):
            prev = history[-1]
            sources = []
            for s in prev["sources"]:
                c = self.corpus.chunk(s["chunk_id"])
                if c:
                    sources.append({**s, "quote": c.raw.strip()})
            return self._finish({
                "question": question, "case": case, "intent": "show_evidence", "status": "ANSWERED",
                "evidence_label": "source excerpts", "segments": [{"text": f"Original passages cited for: \"{prev['question']}\"", "cites": [s["n"] for s in sources]}],
                "sources": sources, "note": "These are the full original passages. Open any of them to read it in context.",
                "interpretation": "Showing the sources of your previous answer.", "focus": prev.get("focus", []),
                "gaps": [], "retrieved": [], "coverage": {"documents_in_case": docs_in_case}, "mode": "lookup"}, t0)

        if ans.ASK_GAPS.search(question) and history:
            prev = history[-1]
            target = prev["question"]
            r = self.ask(target, case, history[:-1], mode="offline")
            return self._finish({**r, "question": question, "intent": "gaps", "segments": [
                {"text": f"Records that would help answer \"{target}\" more conclusively are listed below. "
                         "None of them was found in this case's documents.", "cites": []}],
                "sources": [], "interpretation": f"Checked missing evidence for your previous question: \"{target}\"",
                "mode": "gaps"}, t0)

        res = ans.resolve(question, history, self.graph, case, self.case_year(case))
        retrieval_q = question + " " + " ".join(self.graph.entities[e].name for e in res["focus"])
        found = self.index.search(retrieval_q, case=case, k=10, per_doc=4, boost_terms=res["boost"])
        hits = found["hits"]
        if res["date"]:
            dated = {e.chunk_id for e in self.events if e.date == res["date"]}
            hits.sort(key=lambda h: (h["chunk"].id not in dated, -h["score"]))
        ans.label_hits(question, hits, res["focus"], self.graph, self.events, res["date"], res["linked"])

        topic = ans.topic_terms(question, self.graph, case)
        topic_missing = [t for t in topic if t in found["missing"]]
        gate_fail = ((not hits) or found["coverage"] < ans.MIN_COVERAGE
                     or (topic and len(topic_missing) == len(topic))
                     or (found["top_bm25"] < ans.MIN_BM25 and found["top_dense"] < 0.3))
        use_claude = mode == "claude" or (mode == "auto" and self.llm_available())
        if use_claude and not self._ai_budget_ok():
            use_claude = False
            budget_note = "Hourly AI answer limit reached on this server, so this answer is extractive. "
        else:
            budget_note = ""
        if gate_fail:
            why = []
            if found["missing"]:
                why.append(f"no document in this case mentions: {', '.join(found['missing'])}")
            if topic and len(topic_missing) == len(topic) and len(topic) < len(found["base"]):
                why.append("the case files mention the people or items you asked about, but not what you asked about them")
            if found["top_bm25"] < ans.MIN_BM25:
                why.append(f"the closest passage is a weak match (keyword score {found['top_bm25']:.1f}, needs {ans.MIN_BM25})")
            if not hits:
                why.append("nothing relevant was retrieved")
            result = {"status": "INSUFFICIENT", "sources": [], "mode": "gate",
                      "segments": [{"text": "I can't answer this from the case files, so I'm not giving an answer.", "cites": []}],
                      "note": "Why I abstained: " + "; ".join(why or ["too little matching evidence"]) + ". "
                              f"I searched all {docs_in_case} documents in this case."}
        elif use_claude:
            try:
                result = ans.write_claude(question, hits, history, res["interpretation"])
                result["mode"] = "claude"
            except Exception as e:
                result = ans.write_offline(question, hits)
                result["mode"] = "offline"
                result["note"] = f"Claude unavailable ({type(e).__name__}); showing extractive answer. " + result["note"]
        else:
            result = ans.write_offline(question, hits)
            result["mode"] = "offline"
            if budget_note:
                result["note"] = budget_note + result["note"]

        problems = ans.verify_citations(result, self.corpus.chunk)
        if problems:
            result["note"] = (result.get("note", "") + " Citation check failed: " + "; ".join(problems)).strip()
            result["status"] = "PARTIAL" if result["status"] == "ANSWERED" else result["status"]

        g = gapmod.detect(question, case, hits, self.corpus.case_chunks(case), self.graph, self.events,
                          found["missing"], result["status"])
        for gap in g:
            gap["status"] = self.store.remember_gap(gap)["status"]

        focus = res["focus"]
        evidence_label = ans.overall_label(hits, result["status"])
        if any(gp["text"].startswith("Evidence that identifies") for gp in g) and evidence_label == "direct support":
            evidence_label = "indirect support"
            result["note"] = (result.get("note", "") + " The passages are about the event, but none identifies who did it.").strip()
        result.update({
            "question": question, "case": case, "intent": "question",
            "evidence_label": evidence_label,
            "interpretation": res["interpretation"], "focus": focus, "gaps": g,
            "coverage": {"documents_in_case": docs_in_case,
                         "documents_considered": len({h["chunk"].doc for h in hits}),
                         "passages_considered": len(hits),
                         "documents_cited": len({s["doc"] for s in result["sources"]}),
                         "conflicts": sum(1 for h in hits if h.get("conflict")),
                         "direct": sum(1 for h in hits if h.get("label") == "direct support"),
                         "indirect": sum(1 for h in hits if h.get("label") == "indirect support"),
                         "flagged_passages": sum(1 for h in hits if h["chunk"].flags)},
            "retrieval": {"top_keyword_score": round(found["top_bm25"], 2), "top_vector_similarity": round(found["top_dense"], 2),
                          "terms_covered": round(found["coverage"], 2), "missing_terms": found["missing"],
                          "embedder": self.index.embedder.name},
            "retrieved": [{"chunk_id": h["chunk"].id, "doc": h["chunk"].doc, "case": h["chunk"].case,
                           "start": h["chunk"].start, "end": h["chunk"].end, "text": h["chunk"].raw.strip(),
                           "label": h.get("label"), "conflict": h.get("conflict", []), "flags": h["chunk"].flags,
                           "keyword": round(h["bm25"], 2), "vector": round(h["dense"], 2)} for h in hits],
        })
        return self._finish(result, t0)

    def _finish(self, result: dict, t0: float) -> dict:
        result["elapsed_ms"] = int((time.time() - t0) * 1000)
        result["collection_version"] = self.corpus.version(result["case"])
        try:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            with open(LOG_DIR / "queries.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "case": result["case"],
                                    "question": result["question"], "status": result["status"],
                                    "evidence": result.get("evidence_label"), "mode": result.get("mode"),
                                    "version": result["collection_version"],
                                    "sources": [s["chunk_id"] for s in result.get("sources", [])]}) + "\n")
        except OSError as e:  # logging must never break an answer
            print(f"audit log write failed: {e}")
        return result

    # ------------------------------------------------------------------ views
    def graph_view(self, case: str) -> dict:
        g = self.graph.for_case(case)
        for e in g["edges"]:
            e["review"] = self.store.edge_status(e["id"])
        docs = [{"id": f"doc:{d.doc}", "type": "document", "name": d.title, "doc": d.doc} for d in self.corpus.case_docs(case)]
        return {**g, "documents": docs}

    def timeline_view(self, case: str) -> dict:
        evs = [event_json(e) for e in self.events if e.case == case]
        for e in evs:
            e["entity_names"] = [self.graph.entities[x].name for x in e["entities"] if x in self.graph.entities]
        return {"events": evs, "doc_types": sorted({e["doc_type"] for e in evs}),
                "people": sorted({n for e in evs for x, n in zip(e["entities"], e["entity_names"]) if x.startswith("person:")}),
                "locations": sorted({n for e in evs for x, n in zip(e["entities"], e["entity_names"]) if x.startswith("location:")}),
                "documents": sorted({e["doc"] for e in evs})}

    def unanswered(self, case: str) -> list[dict]:
        out, seen = [], set()
        f = LOG_DIR / "queries.jsonl"
        if f.exists():
            for line in f.read_text().splitlines():
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("case") == case and r.get("status") == "INSUFFICIENT" and r["question"] not in seen:
                    seen.add(r["question"]); out.append(r)
        return out
