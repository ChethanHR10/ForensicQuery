"""Missing-evidence detector.

For a question and the passages retrieved for it, list records that would make the answer
more conclusive and that were NOT found in the indexed collection. Wording is careful:
"not found in the supplied documents" never means "does not exist", and a gap is never
treated as evidence of anything.
"""
from __future__ import annotations

import hashlib
import re

NOT_FOUND = "Not found in the supplied documents. This does not mean the record does not exist."

# (trigger on question, what is needed, words whose presence in the case would mean it was found,
#  suggested follow-up searches, document types that may help)
RULES = [
    (r"\bwho\b.*\b(stole|took|did|responsible|carried|entered|used|broke|done)\b|\bculprit\b|\bsuspect\b|\bidentif",
     "Evidence that identifies the person involved, independent of a badge or vehicle sighting",
     ["identified", "recognised", "recognized", "face visible", "positively"],
     ["Was anyone identified on CCTV?", "Who returned or was issued the badge?"],
     ["identifiable CCTV stills", "witness identification record", "badge issue/return register"]),
    (r"\bmeet|\bmet\b|\bmeeting\b",
     "Independent confirmation that the meeting took place, and when",
     ["receipt", "attendance", "attended", "calendar", "bill", "invoice"],
     ["Is there a receipt or calendar entry for the meeting?", "What does Ravi Desai say about the meeting?"],
     ["the other party's statement", "venue receipt or CCTV", "calendar entries", "location data"]),
    (r"\bplate\b|\bvan\b|\bvehicle\b|\bregistration\b",
     "Vehicle registration or plate records for the vehicle seen",
     ["registration number", "registered owner", "anpr", "rto"],
     ["Which cameras covered the road outside the gate?"],
     ["traffic or ANPR camera records", "vehicle registration lookup", "neighbouring premises CCTV"]),
    (r"\bpaid\b|\bpayment\b|\bmoney\b|\bbribe\b|\bgift\b|\baccount\b",
     "Records tracing the money beyond the payee, and the full identity of each approver",
     ["bank statement", "beneficiary", "transfer to", "withdrawal"],
     ["Who is 'A. Fernandez' in the approver field?", "Where did the advance go after 18 March?"],
     ["payee bank statement", "finance approval workflow log", "user-ID audit trail"]),
    (r"\bcamera\b|\bcctv\b|\bfootage\b|\brecord(ing)?\b",
     "A technical record explaining gaps in recording",
     ["maintenance log", "power failure", "cable cut", "tampered", "dvr log"],
     ["What does the recorder log say about Cam 3?"],
     ["DVR/NVR system log", "maintenance tickets", "power supply logs"]),
    (r"\bscore|\bevaluat|\bchanged\b|\brevised\b|\barithmetic\b",
     "Documentation explaining why the evaluation changed",
     ["error explained", "recalculation", "committee minutes", "minutes"],
     ["Were committee minutes kept for 13-16 March?"],
     ["committee minutes", "file history of the evaluation sheet", "email approving the revision"]),
    (r"\bcall(ed|s)?\b|\bphone\b|\bcontact(ed)?\b|\bnumber\b",
     "Subscriber details for every number involved",
     ["subscriber:", "belongs to", "registered to"],
     ["Who uses +91-90000-55321?"],
     ["subscriber records from the operator", "contact lists from seized devices"]),
]


def _gid(case: str, text: str) -> str:
    return hashlib.sha1(f"{case}|{text}".encode()).hexdigest()[:10]


def detect(question: str, case: str, hits: list[dict], case_chunks: list, graph, events, missing_terms: list[str],
           status: str) -> list[dict]:
    q = question.lower()
    case_text = " ".join(c.raw.lower() for c in case_chunks)
    gaps: list[dict] = []

    def add(text: str, why: str, searches: list[str], types: list[str], kind: str = "record"):
        gaps.append({"id": _gid(case, text), "case": case, "question": question, "text": text, "why": why,
                     "searches": searches, "doc_types": types, "kind": kind, "status_note": NOT_FOUND})

    for trig, need, found_words, searches, types in RULES:
        if re.search(trig, q) and not any(w in case_text for w in found_words):
            add(need, f"No passage in this case mentions: {', '.join(found_words[:4])}.", searches, types)

    hit_chunks = [h["chunk"] for h in hits]
    direct_ids = {h["chunk"].id for h in hits if h.get("label") == "direct support"}

    # entities in the retrieved evidence that rest on a single document
    seen = set()
    for c in hit_chunks:
        for eid in graph.entities_in(c.id):
            e = graph.entities[eid]
            if eid in seen or e.type not in ("person", "identifier", "phone", "account"):
                continue
            seen.add(eid)
            if e.name.lower() in q or any(p in q for p in e.name.lower().split() if len(p) > 3):
                if len(e.docs) == 1:
                    add(f"Corroboration for '{e.name}' from a second source",
                        f"Only one document ({next(iter(e.docs))}) mentions {e.name}.",
                        [f"Which other records mention {e.name}?"], ["independent records or statements"], "corroboration")

    # unidentified phone numbers in the evidence
    for c in hit_chunks:
        for eid in graph.entities_in(c.id):
            e = graph.entities[eid]
            if e.type != "phone" or eid in seen:
                continue
            seen.add(eid)
            owners = [x for x in graph.edges.values() if eid in (x.src, x.dst) and "phone" in x.label]
            if not owners:
                add(f"Subscriber details for {e.name}",
                    f"{e.name} appears in the evidence but no document says who uses it.",
                    [f"Who uses {e.name}?"], ["operator subscriber record"], "identity")

    # names that appear only as an initial
    for c in hit_chunks:
        for eid in graph.entities_in(c.id):
            e = graph.entities[eid]
            if e.type == "person" and re.match(r"^[A-Z]\. ", e.name) and eid not in seen:
                seen.add(eid)
                add(f"Full identity of '{e.name}'",
                    f"The source gives only an initial and surname ('{e.name}'). Similar names exist in the case, "
                    "so the system does not assume who this is.",
                    [f"Who is {e.name}?"], ["system user-ID audit trail", "staff directory"], "identity")

    # conflicting timestamps among the retrieved passages
    for ev in events:
        if ev.chunk_id in direct_ids and any(f.startswith("possible conflict") for f in ev.flags):
            add("A record that settles the conflicting times or dates",
                f"{ev.doc} line {ev.start} gives '{ev.original}', which another source contradicts.",
                ["Show the timeline conflicts for this case"], ["clock-synchronisation records", "a clarifying statement"],
                "conflict")
            break

    if status == "INSUFFICIENT" and missing_terms:
        add(f"Any record mentioning: {', '.join(missing_terms)}",
            "The question asks about something no indexed document mentions.",
            [], ["a document type that would record this"], "absent")

    uniq = {}
    for g in gaps:
        uniq.setdefault(g["id"], g)
    return list(uniq.values())
