"""Entity and relationship extraction with provenance.

Design rules:
* Every entity mention and every edge points at the passage (chunk id, document, lines) it came from.
* "explicit" edges are stated by a source (an email header, a log row, "X belongs to Y").
  "inferred" edges are system-made (two entities mentioned in one passage).
* Entities are never merged on name similarity. Similar names get an "uncertain" edge that a
  reviewer can confirm or reject.
"""
from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from dataclasses import dataclass, field
from difflib import SequenceMatcher

from ingest import Chunk

RX = {
    "email": re.compile(r"\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b"),
    "phone": re.compile(r"\+\d{2}-\d{5}-\d{5}"),
    "account": re.compile(r"\b(?:X{4}-){1,3}\d{4}\b"),
    "identifier": re.compile(r"\b[A-Z]{2,5}-(?:[A-Z]{2,4}-)?\d{2,5}(?:-\d{2,4}){0,3}\b"),
    "organization": re.compile(r"\b(?:[A-Z][A-Za-z]+ ){1,3}(?:Pvt Ltd|Castings|Steelworks|HVAC|Data Lab|Water Board|"
                               r"Forensic Unit|Vigilance Cell)\b"),
    "location": re.compile(r"\b(?:Door [A-Z]|Rack [A-Z]-\d+|Server Hall|Loading Bay|Main Entrance|front gate|"
                           r"(?:[A-Z][a-z]+ ){1,2}(?:Cafe|Industrial Park))\b"),
}
TITLED = re.compile(r"\b(?:Mr\.|Ms\.|Mrs\.|Dr\.|Sub-Inspector|Inspector)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)+)")
FIELD_NAME = re.compile(r"\b(?:Witness|Interviewee|Interviewer|Examiner|Reporting officer|Recorded by|Participants|"
                        r"badge_holder|subscriber|Approved by)\s*:\s*([A-Z][A-Za-z.]*(?: [A-Z][a-z]+)+)")
EMAIL_NAME = re.compile(r"(?:From|To):\s*([A-Z][a-z]+(?: [A-Z][a-z]+)+)\s*<")
CHAT_SPEAKER = re.compile(r"^\[[\d\- :]+\]\s*([A-Z][a-z]+(?: [A-Z][a-z]+)+):")
INITIAL_NAME = re.compile(r"\b([A-Z]\. [A-Z][a-z]+)\b")
NARRATIVE_NAME = re.compile(r"\b([A-Z][a-z]{2,}) ([A-Z][a-z]{2,})\b")
NOT_NAME_WORDS = set("""Dear The This That When Before After Version Email Item Cam Door Rack Tender Payment Interview
Witness Case Date Note Source Subject Mobilisation Total Purchase Asset Velvet Konkan Harbourline Coastline Northgate
Brightline Regional Facility Lakeside Harbour Server Main Loading Sub Inspector Incident Report Statement Message Extract
Forensic Examination Register Recovered Shared Drive Complaint Intake Memo Summary Scope Initial Actions Items Findings
Conclusion Notes Notable Camera Footage Index Fictional Evaluation Sheets Reminder System Work Good Thanks Fine Let
Pipes Steelworks Castings Data Lab Water Board Vigilance Cell Unit Park Industrial Cafe Hall Bay Gate Entrance Advice
Field Value Approved Payee Purpose Amount Ductile Iron Monday Friday Saturday Sunday November March December""".split())
COMMON_WORDS = set("It He She We They This That There No Not Item Its His Her Our Then".split())
TITLE_IDS = re.compile(r"(?:^#.*|Case number:.*)")


def _norm(name: str) -> str:
    return re.sub(r"\s+", " ", name.strip().rstrip(".,;:")).lower()


@dataclass
class Entity:
    id: str
    type: str
    name: str
    mentions: list[str] = field(default_factory=list)   # chunk ids
    docs: set = field(default_factory=set)

    def to_json(self) -> dict:
        return {"id": self.id, "type": self.type, "name": self.name, "mentions": self.mentions,
                "docs": sorted(self.docs), "count": len(self.mentions)}


@dataclass
class Edge:
    id: str
    src: str
    dst: str
    label: str
    kind: str            # explicit | inferred | uncertain
    provenance: list[dict] = field(default_factory=list)

    def to_json(self) -> dict:
        return {"id": self.id, "src": self.src, "dst": self.dst, "label": self.label, "kind": self.kind,
                "provenance": self.provenance}


def _prov(c: Chunk, excerpt: str | None = None) -> dict:
    return {"chunk_id": c.id, "doc": c.doc, "title": c.title, "start": c.start, "end": c.end,
            "section": c.section, "excerpt": (excerpt or c.raw).strip()}


class Graph:
    def __init__(self, chunks: list[Chunk]):
        self.chunks = chunks
        self.entities: dict[str, Entity] = {}
        self.edges: dict[str, Edge] = {}
        self.chunk_entities: dict[str, set[str]] = defaultdict(set)
        self._build()

    # ------------------------------------------------------------------ helpers
    def _ent(self, etype: str, name: str, c: Chunk | None) -> str:
        name = name.strip()
        if etype == "person":
            name = re.sub(r"^(?:Mr\.|Ms\.|Mrs\.|Dr\.|Sub-Inspector|Inspector)\s+", "", name)
        if etype == "organization":
            name = re.sub(r"^The\s+", "", name)
        eid = f"{etype}:{_norm(name)}"
        e = self.entities.get(eid)
        if not e:
            e = self.entities[eid] = Entity(eid, etype, name.strip().rstrip(".,;:"))
        if c is not None and c.id not in e.mentions:
            e.mentions.append(c.id); e.docs.add(c.doc)
            self.chunk_entities[c.id].add(eid)
        return eid

    def _edge(self, src: str, dst: str, label: str, kind: str, c: Chunk, excerpt: str | None = None) -> None:
        if src == dst:
            return
        key = hashlib.sha1(f"{src}|{dst}|{label}|{kind}".encode()).hexdigest()[:10]
        e = self.edges.get(key)
        if not e:
            e = self.edges[key] = Edge(key, src, dst, label, kind)
        if all(p["chunk_id"] != c.id for p in e.provenance):
            e.provenance.append(_prov(c, excerpt))

    # ------------------------------------------------------------------ extraction
    def _build(self) -> None:
        title_ids = set()
        for c in self.chunks:
            for m in TITLE_IDS.finditer(c.raw):
                title_ids.update(RX["identifier"].findall(m.group(0)))
        # case numbers and document reference numbers appear in headers; they are not evidence entities
        for c in self.chunks:
            title_ids.update(re.findall(r"\b(?:FQ|IR|WS|CV|MX|FR|AR|CM|EM|IN|PA|TE|SD)-\d{3,4}(?:-\d+)?(?:-[A-Z])?\b", c.raw))

        known_people: set[str] = set()
        for c in self.chunks:
            for rx in (TITLED, FIELD_NAME, EMAIL_NAME, CHAT_SPEAKER):
                for m in rx.finditer(c.raw if rx is not CHAT_SPEAKER else c.raw.strip()):
                    known_people.add(m.group(1))
            if c.speaker:
                known_people.add(c.speaker)

        for c in self.chunks:
            raw = c.raw
            masked = raw
            for etype in ("email", "phone", "account", "organization", "location"):
                for m in RX[etype].finditer(raw):
                    if etype == "organization" and len(re.sub(r"^The\s+", "", m.group(0)).split()) < 2:
                        continue
                    self._ent(etype, m.group(0), c)
                    masked = masked.replace(m.group(0), " ")
            for m in RX["identifier"].finditer(masked):
                if m.group(0) not in title_ids and not m.group(0).startswith("XX"):
                    self._ent("identifier", m.group(0), c)
            # people: titled / labelled names, initials, known names, then cautious narrative names
            names = set()
            for rx in (TITLED, FIELD_NAME, EMAIL_NAME):
                names.update(m.group(1) for m in rx.finditer(raw))
            m = CHAT_SPEAKER.match(raw.strip())
            if m:
                names.add(m.group(1))
            names.update(n for n in known_people if n in raw)
            names.update(n for n in INITIAL_NAME.findall(raw) if n.split()[1] not in NOT_NAME_WORDS | COMMON_WORDS)
            if not raw.lstrip().startswith("#"):
                for m in NARRATIVE_NAME.finditer(masked):
                    if m.group(1) not in NOT_NAME_WORDS and m.group(2) not in NOT_NAME_WORDS:
                        names.add(m.group(0))
            # drop a name that is part of a longer name in the same passage
            names = {n for n in names if not any(n != o and n in o for o in names)}
            for n in names:
                self._ent("person", n, c)
            if c.speaker and c.speaker in names:
                pass

        self._explicit_edges()
        self._inferred_edges()
        self._similar_names()

    def _person(self, name: str) -> str | None:
        eid = f"person:{_norm(name)}"
        return eid if eid in self.entities else None

    def _explicit_edges(self) -> None:
        payments: dict[str, dict] = defaultdict(dict)     # doc -> field -> (value, chunk)
        for c in self.chunks:
            raw = c.raw
            # email header block
            frm = re.search(r"From:\s*([^<\n]+?)\s*<([^>]+)>", raw)
            to = re.search(r"To:\s*([^<\n]+?)\s*<([^>]+)>", raw)
            date = re.search(r"Date:\s*(.+)", raw)
            if frm and to:
                s, d = self._ent("person", frm.group(1), c), self._ent("person", to.group(1), c)
                self._edge(s, d, f"emailed ({date.group(1).strip() if date else 'date not stated'})", "explicit", c)
                for nm, addr in (frm.groups(), to.groups()):
                    self._edge(self._ent("person", nm, c), self._ent("email", addr, c), "uses email address", "explicit", c)
            # call log rows
            if c.doc_type == "call log":
                cols = _row(c.text)
                if "caller" in cols and "callee" in cols:
                    self._edge(self._ent("phone", cols["caller"].strip(), c), self._ent("phone", cols["callee"].strip(), c),
                               "called", "explicit", c)
            # badge log rows
            if c.doc_type == "access log":
                cols = _row(c.text)
                if "badge_id" in cols:
                    b = self._ent("identifier", cols["badge_id"].strip(), c)
                    holder = cols.get("badge_holder", "").strip()
                    if holder:
                        org = RX["organization"].search(holder)
                        h = self._ent("organization", org.group(0), c) if org else self._ent("person", holder, c)
                        self._edge(b, h, "registered to (per badge system)", "explicit", c)
                    if "door" in cols:
                        self._edge(b, self._ent("location", cols["door"].strip(), c),
                                   f"badge used ({cols.get('direction', '').strip()})", "explicit", c)
            # "<ID> is with me / with my helper <Name>"
            for m in re.finditer(r"\b([A-Z]{2,5}-\d{2,5}) is with (me|my \w+ ([A-Z][a-z]+)|([A-Z][a-z]+(?: [A-Z][a-z]+)?))", raw):
                holder = c.speaker if m.group(2) == "me" else (m.group(3) or m.group(4))
                if holder:
                    self._edge(self._ent("identifier", m.group(1), c), self._ent("person", holder, c),
                               "held by (stated in message)", "explicit", c, m.group(0))
            # phone ownership statements
            for m in re.finditer(r"\b(?:[Mm]y|his|her) mobile(?: number)? is (\+\d{2}-\d{5}-\d{5})", raw):
                if c.speaker:
                    self._edge(self._ent("person", c.speaker, c), self._ent("phone", m.group(1), c),
                               "uses phone (self-stated)", "explicit", c, m.group(0))
            for m in re.finditer(r"(\+\d{2}-\d{5}-\d{5}) belongs to ([A-Z][a-z]+(?: [A-Z][a-z]+)+)", raw):
                self._edge(self._ent("person", m.group(2), c), self._ent("phone", m.group(1), c),
                           f"uses phone (stated by {c.speaker or 'source'})", "explicit", c, m.group(0))
            for m in re.finditer(r"(\+\d{2}-\d{5}-\d{5}) \(subscriber: ([^)]+)\)", raw):
                self._edge(self._ent("person", m.group(2), c), self._ent("phone", m.group(1), c),
                           "subscriber of record", "explicit", c, m.group(0))
            # field/value records (payment advice)
            fm = re.match(r"^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$", raw.strip())
            if fm and c.doc_type == "financial record":
                payments[c.doc][fm.group(1).lower()] = (fm.group(2), c)
            # "<payment> to <Org> was processed by <Name>"
            for m in re.finditer(r"processed by ([A-Z][a-z]+ [A-Z][a-z]+)", raw):
                sent = next((s for s in re.split(r"(?<=[.!?])\s+", raw) if m.group(0) in s), raw)
                org = RX["organization"].search(sent) or re.search(r"payment to ([A-Z][a-z]+ [A-Z][a-z]+)", sent)
                if org:
                    oname = org.group(1) if org.re is not RX["organization"] else org.group(0)
                    oid = next((e.id for e in self.entities.values() if e.type == "organization"
                                and e.name.lower().startswith(oname.lower())), None) or self._ent("organization", oname, c)
                    self._edge(self._ent("person", m.group(1), c), oid,
                               f"processed payment to (stated by {c.speaker or 'source'})", "explicit", c, sent)
        for doc, fields in payments.items():
            ref = fields.get("payment reference")
            if not ref:
                continue
            pid = self._ent("identifier", ref[0], ref[1])
            if "approved by" in fields:
                v, c = fields["approved by"]
                self._edge(self._ent("person", v, c), pid, "approved payment", "explicit", c)
            if "payee" in fields:
                v, c = fields["payee"]
                payee = self._ent("organization", v, c)
                self._edge(pid, payee, f"paid to ({fields.get('amount', ('?',))[0]})", "explicit", c)
                if "payee account" in fields:
                    va, ca = fields["payee account"]
                    acct = RX["account"].search(va)
                    if acct:
                        self._edge(payee, self._ent("account", acct.group(0), ca), "payee account", "explicit", ca)

    def _inferred_edges(self) -> None:
        explicit_pairs = {frozenset((e.src, e.dst)) for e in self.edges.values()}
        for c in self.chunks:
            ents = sorted(e for e in self.chunk_entities.get(c.id, ()) if not e.startswith(("location:", "email:")))
            for i, a in enumerate(ents):
                for b in ents[i + 1:]:
                    if frozenset((a, b)) not in explicit_pairs:
                        self._edge(a, b, "mentioned together", "inferred", c)

    def _similar_names(self) -> None:
        people = [e for e in self.entities.values() if e.type == "person"]
        for i, a in enumerate(people):
            for b in people[i + 1:]:
                if similar_names(a.name, b.name):
                    for ent in (a, b):   # provenance: the real passages where each name appears
                        c = next(ch for ch in self.chunks if ch.id == ent.mentions[0])
                        self._edge(a.id, b.id, "similar name: NOT assumed to be the same person", "uncertain", c)

    # ------------------------------------------------------------------ views
    def for_case(self, case: str) -> dict:
        cids = {c.id for c in self.chunks if c.case == case}
        ents = [e for e in self.entities.values() if any(m in cids for m in e.mentions)]
        eids = {e.id for e in ents}
        edges = [e for e in self.edges.values() if e.src in eids and e.dst in eids
                 and any(p["chunk_id"] in cids for p in e.provenance)]
        return {"entities": [e.to_json() for e in ents], "edges": [e.to_json() for e in edges]}

    def entities_in(self, chunk_id: str) -> set[str]:
        return self.chunk_entities.get(chunk_id, set())

    def find_in_text(self, text: str, case: str | None = None) -> list[str]:
        """Entities whose name appears in free text (used for questions and follow-ups)."""
        t = text.lower()
        out = []
        for e in self.entities.values():
            if case and not any(m.startswith(case + "/") for m in e.mentions):
                continue
            n = e.name.lower()
            if n in t or (e.type == "person" and len(n.split()) > 1 and re.search(rf"\b{re.escape(n.split()[0])}\b", t)
                          and not n.startswith(("a.",))):
                out.append(e.id)
        return out


def _row(text: str) -> dict:
    body = text.split(" row: ", 1)[-1]
    return {k.strip(): v.strip() for k, v in (p.split(": ", 1) for p in body.split("; ") if ": " in p)}


def similar_names(a: str, b: str) -> bool:
    a1, b1 = _norm(a), _norm(b)
    if a1 == b1:
        return False
    pa, pb = a1.replace(".", "").split(), b1.replace(".", "").split()
    if len(pa) < 2 or len(pb) < 2:
        return False
    sur = SequenceMatcher(None, pa[-1], pb[-1]).ratio()
    first_ok = pa[0][0] == pb[0][0] and (len(pa[0]) == 1 or len(pb[0]) == 1 or
                                         SequenceMatcher(None, pa[0], pb[0]).ratio() >= 0.7)
    return sur >= 0.8 and first_ok
