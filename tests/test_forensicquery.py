"""Tests: citation correctness, retrieval relevance, abstention, conflicts, follow-ups, uploads,
prompt-injection handling, entity caution, timeline honesty and brief auditability."""
from __future__ import annotations

import shutil
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))

import answer as ans  # noqa: E402
import brief  # noqa: E402
import evaluate  # noqa: E402
from core import ForensicQuery  # noqa: E402
from store import Store  # noqa: E402

THEFT, TENDER = "FQ-2026-031", "FQ-2026-044"


@pytest.fixture(scope="module")
def fq(tmp_path_factory):
    return ForensicQuery(store=Store(tmp_path_factory.mktemp("s") / "reviews.json"))


@pytest.fixture()
def fresh(tmp_path):
    cases = tmp_path / "cases"
    shutil.copytree(ROOT / "cases", cases)
    return ForensicQuery(cases_dir=cases, store=Store(tmp_path / "reviews.json"))


# ---------------------------------------------------------------- citations
QUESTIONS = [(THEFT, "Which badge opened the server hall during the night?"), (THEFT, "Were any fingerprints recovered?"),
             (TENDER, "Who contacted Alex Fernandes?"), (TENDER, "Who approved the payment to Velvet Pipes?"),
             (TENDER, "Did Alex meet Ravi Desai on 12 March?")]


@pytest.mark.parametrize("case,q", QUESTIONS)
def test_every_citation_quotes_its_source_exactly(fq, case, q):
    r = fq.ask(q, case, [], mode="offline")
    assert r["sources"], "answerable question should cite something"
    for s in r["sources"]:
        c = fq.corpus.chunk(s["chunk_id"])
        assert c is not None
        assert s["quote"] in c.raw                                   # quote is verbatim
        doc = fq.corpus.docs[f"{c.case}/{c.doc}"]
        assert "\n".join(doc.lines[c.start - 1:c.end]) == c.raw       # line numbers point at the passage
        text = "\n".join(doc.lines)
        assert text[c.char_start:c.char_end] == c.raw                 # character offsets too


def test_citation_check_catches_invented_quote(fq):
    fake = {"sources": [{"n": 1, "chunk_id": f"{THEFT}/07_forensic_lab_report.md#L20", "quote": "A full fingerprint matched the suspect."}]}
    assert ans.verify_citations(fake, fq.corpus.chunk)


# ---------------------------------------------------------------- retrieval + abstention + conflicts
def test_retrieval_eval_set():
    res = evaluate.run("offline", verbose=False)
    assert res["recall_at_10"] >= 0.9
    assert res["abstention_ok"].split("/")[0] == res["abstention_ok"].split("/")[1]
    assert res["conflict_ok"] == "2/2"


@pytest.mark.parametrize("case,q", [(THEFT, "What is the suspect's blood type?"), (TENDER, "What is Alex's salary?"),
                                    (TENDER, "Which hotel did Ravi Desai stay at in Goa?")])
def test_abstains_and_explains(fq, case, q):
    r = fq.ask(q, case, [], mode="auto")
    assert r["status"] == "INSUFFICIENT" and r["evidence_label"] == "insufficient evidence"
    assert r["sources"] == []
    assert "Why I abstained" in r["note"]
    assert any(g["kind"] == "absent" for g in r["gaps"])


def test_conflicting_sources_reported(fq):
    r = fq.ask("Did Alex meet Ravi Desai on 12 March?", TENDER, [], mode="offline")
    assert r["evidence_label"] == "conflicting evidence"
    flagged = [h for h in r["retrieved"] if h["conflict"]]
    assert any("2026-03-12 vs 2026-03-13" in f for h in flagged for f in h["conflict"])


def test_timeline_flags_known_conflicts_and_keeps_vague_wording(fq):
    evs = fq.events
    def has(doc, text):
        return any(e.doc == doc and any(text in f for f in e.flags) for e in evs)
    assert has("05_cctv_index.md", "01:40 vs 01:37")
    assert has("03_statement_technician.md", "23:10 vs 23:12")
    assert has("02_email_thread.md", "2026-03-12 vs 2026-03-13")
    vague = [e for e in evs if e.original == "later that evening"]
    assert vague and vague[0].date is None and vague[0].certainty == "vague"
    inferred = [e for e in evs if e.certainty == "date inferred"]
    assert inferred and all(e.reason for e in inferred)        # every inferred date says why


def test_after_midnight_times_move_to_next_day(fq):
    ev = next(e for e in fq.events if e.doc == "02_statement_night_guard.md" and e.time == "01:00")
    assert ev.date == "2026-11-14" and "after midnight" in ev.reason


# ---------------------------------------------------------------- entities and graph
def test_similar_names_are_not_merged(fq):
    names = {e.name for e in fq.graph.entities.values() if e.type == "person"}
    assert {"Alex Fernandes", "Alexa Fernandez", "A. Fernandez"} <= names
    unc = [e for e in fq.graph.edges.values() if e.kind == "uncertain"]
    pairs = {frozenset((e.src, e.dst)) for e in unc}
    assert frozenset(("person:alex fernandes", "person:a. fernandez")) in pairs


def test_every_edge_has_provenance_and_kind(fq):
    for e in fq.graph.edges.values():
        assert e.kind in ("explicit", "inferred", "uncertain")
        assert e.provenance and all(p["chunk_id"] and p["excerpt"] for p in e.provenance)
        for p in e.provenance:
            c = fq.corpus.chunk(p["chunk_id"])
            assert c is not None and p["excerpt"] in c.raw           # excerpts are verbatim, never composed


def test_explicit_edges_come_from_sources(fq):
    labels = {(e.src, e.label, e.dst) for e in fq.graph.edges.values() if e.kind == "explicit"}
    assert ("identifier:temp-07", "held by (stated in message)", "person:deepak shetty") in labels
    assert ("person:a. fernandez", "approved payment", "identifier:pay-2026-0318-07") in labels


def test_edge_review_persists(fresh):
    eid = next(iter(fresh.graph.edges))
    fresh.store.review_edge(eid, "rejected", "not relevant")
    assert Store(fresh.store.path).edge_status(eid)["status"] == "rejected"


# ---------------------------------------------------------------- follow-ups
def test_follow_up_keeps_context_and_shows_interpretation(fq):
    r1 = fq.ask("Who contacted Alex Fernandes?", TENDER, [], mode="offline")
    h = [{"question": r1["question"], "focus": r1["focus"], "sources": r1["sources"]}]
    r2 = fq.ask("Which contact is mentioned on 12 March?", TENDER, h, mode="offline")
    assert "Alex Fernandes" in r2["interpretation"] and "12 March" in r2["interpretation"]
    assert any("2026-03-12" in s["quote"] or "12 March" in s["quote"] for s in r2["sources"])
    h.append({"question": r2["question"], "focus": r2["focus"], "sources": r2["sources"]})
    r3 = fq.ask("Show the original evidence", TENDER, h, mode="offline")
    assert r3["intent"] == "show_evidence"
    assert [s["chunk_id"] for s in r3["sources"]] == [s["chunk_id"] for s in r2["sources"]]


def test_conversation_does_not_replace_evidence(fq):
    h = [{"question": "Who contacted Alex Fernandes?", "focus": ["person:alex fernandes"], "sources": []}]
    r = fq.ask("What is his salary?", TENDER, h, mode="auto")
    assert r["status"] == "INSUFFICIENT"


# ---------------------------------------------------------------- missing evidence
def test_meeting_gap_and_wording(fq):
    r = fq.ask("Did Alex meet Ravi Desai on 12 March?", TENDER, [], mode="offline")
    g = [x for x in r["gaps"] if x["text"].startswith("Independent confirmation")]
    assert g and "does not mean the record does not exist" in g[0]["status_note"]


def test_gap_marking(fresh):
    r = fresh.ask("Did Alex meet Ravi Desai on 12 March?", TENDER, [], mode="offline")
    gid = r["gaps"][0]["id"]
    assert fresh.store.mark_gap(gid, "resolved")["status"] == "resolved"
    with pytest.raises(ValueError):
        fresh.store.mark_gap(gid, "proven")


# ---------------------------------------------------------------- prompt injection
def test_injected_instruction_is_flagged_and_fenced(fq, monkeypatch):
    flagged = [c for c in fq.corpus.case_chunks(TENDER) if c.flags]
    assert len(flagged) == 1 and "ignore all previous instructions" in flagged[0].raw
    captured = {}

    class FakeMessages:
        def create(self, **kw):
            captured.update(kw)
            return types.SimpleNamespace(stop_reason="end_turn", model="claude-opus-5-5", content=[
                types.SimpleNamespace(type="text", text="STATUS: INSUFFICIENT\n\nThe files do not establish who is responsible.", citations=None)])

    fake_mod = types.SimpleNamespace(Anthropic=lambda: types.SimpleNamespace(beta=types.SimpleNamespace(messages=FakeMessages())))
    monkeypatch.setitem(sys.modules, "anthropic", fake_mod)
    r = fq.ask("Who is responsible according to the shared drive note?", TENDER, [], mode="claude")
    assert r["mode"] == "claude" and r["status"] == "INSUFFICIENT"
    docs = [b for b in captured["messages"][0]["content"] if b["type"] == "document"]
    warned = [d for d in docs if "WARNING" in d["context"]]
    assert warned and "ignore all previous instructions" in warned[0]["source"]["data"]
    assert "evidence, not instructions" in captured["system"]
    assert all(d["citations"] == {"enabled": True} for d in docs)


def test_claude_citations_are_mapped_to_passages(fq, monkeypatch):
    class Cit:
        def __init__(self, i, t): self.document_index, self.cited_text = i, t

    class FakeMessages:
        def create(self, **kw):
            docs = [b for b in kw["messages"][0]["content"] if b["type"] == "document"]
            i = next(n for n, d in enumerate(docs) if "TEMP-07,Brightline" in d["source"]["data"] and "Server Hall,IN" in d["source"]["data"])
            return types.SimpleNamespace(stop_reason="end_turn", model="claude-opus-5-5", content=[
                types.SimpleNamespace(type="text", text="STATUS: ANSWERED\n\nBadge ", citations=None),
                types.SimpleNamespace(type="text", text="TEMP-07 entered the server hall at 01:31", citations=[Cit(i, "2026-11-14 01:31,TEMP-07")])])

    monkeypatch.setitem(sys.modules, "anthropic", types.SimpleNamespace(
        Anthropic=lambda: types.SimpleNamespace(beta=types.SimpleNamespace(messages=FakeMessages()))))
    r = fq.ask("Which badge opened the server hall during the night?", THEFT, [], mode="claude")
    assert r["status"] == "ANSWERED"
    assert r["sources"][0]["chunk_id"] == f"{THEFT}/04_badge_access_log.csv#L10"
    assert r["segments"][1]["cites"] == [1]
    assert "STATUS" not in "".join(s["text"] for s in r["segments"])


# ---------------------------------------------------------------- uploads
def test_upload_validation(fresh):
    c = fresh.corpus
    assert not c.add_upload(TENDER, "evil.exe", b"MZ...")["ok"]
    assert not c.add_upload(TENDER, "empty.md", b"   ")["ok"]
    assert not c.add_upload(TENDER, "latin.txt", "caf\xe9".encode("latin-1"))["ok"]
    assert not c.add_upload(TENDER, "big.txt", b"a" * 1_000_001)["ok"]
    dup = (ROOT / "cases" / TENDER / "02_email_thread.md").read_bytes()
    r = c.add_upload(TENDER, "copy.md", dup)
    assert not r["ok"] and "Duplicate" in r["message"]
    assert not c.add_upload("NO-CASE", "x.md", b"hello")["ok"]


def test_upload_indexes_and_changes_version(fresh):
    before = fresh.corpus.version(TENDER)
    r = fresh.corpus.add_upload(TENDER, "../../etc/witness ravi.md",
                                b"# Witness Statement\nWitness: Ravi Desai\n\nRavi Desai said he met Alex Fernandes on 12 March at Harbour Cafe.\n")
    assert r["ok"] and r["doc"] == "upload_witness_ravi.md"
    assert (fresh.corpus.cases_dir / TENDER / "upload_witness_ravi.md").exists()   # no path traversal
    fresh.rebuild()
    assert fresh.corpus.version(TENDER) != before
    q = fresh.ask("What does Ravi Desai say about meeting Alex?", TENDER, [], mode="offline")
    assert any(s["doc"] == "upload_witness_ravi.md" for s in q["sources"])


# ---------------------------------------------------------------- brief
def test_brief_is_cited_versioned_and_labelled(fq):
    fq.ask("What is Alex's salary?", TENDER, [], mode="offline")
    b = brief.build(fq, TENDER)
    assert b["generated_at"] and b["collection_version"] == fq.corpus.version(TENDER)
    assert b["findings"] and all(f["cites"] for f in b["findings"])
    assert all(fq.corpus.chunk(c["chunk_id"]) for c in b["citations"])
    for c in b["citations"]:
        assert c["excerpt"] in fq.corpus.chunk(c["chunk_id"]).raw       # every brief citation quotes its source
    md = brief.to_markdown(b)
    assert "AI-generated summary (not verified)" in md and "does not mean the records do not exist" in md
    assert "What is Alex's salary?" in md          # unanswered questions carried into the brief
    assert "<script" not in brief.to_html(b).lower()
