"""Timeline extraction: dated events with the original wording, certainty labels and conflict flags.

Nothing is placed silently. Every normalised date says how it was obtained:
  exact          the source states the full date (and time, if shown)
  approximate    the source hedges ("about", "around")
  year inferred  "12 March" with the year taken from the same document
  date inferred  a time with no date, placed using the nearest date stated earlier in the
                 same document (or "night of 13-14 November"); the reason is recorded
  vague          wording such as "later that evening": kept but NOT placed on the timeline
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field, asdict
from datetime import date, datetime, timedelta

from ingest import Chunk
from retrieval import tokenize, STOP

MONTHS = {m: i for i, m in enumerate("january february march april may june july august september october "
                                     "november december".split(), start=1)}
MON = r"(January|February|March|April|May|June|July|August|September|October|November|December)"

P_ISO = re.compile(r"\b(20\d\d)-(\d\d)-(\d\d)[ T](\d\d):(\d\d)\b")
P_DMY = re.compile(rf"\b(\d{{1,2}}) {MON}(?: (20\d\d))?(?:,? (?:at )?(\d{{1,2}}):(\d\d))?\b")
P_NIGHT = re.compile(rf"night of (\d{{1,2}})\s*-\s*(\d{{1,2}}) {MON}")
P_TIME = re.compile(r"\b(?:(about|around|approximately|roughly|at about|at around)\s+)?(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)\b"
                    r"(?:\s+to\s+([01]?\d|2[0-3]):([0-5]\d))?")
P_TIME_ON = re.compile(rf"\b([01]?\d|2[0-3]):([0-5]\d) on (\d{{1,2}}) {MON}(?: (20\d\d))?")
P_PM = re.compile(r"\b(\d{1,2})\s*(am|pm)\b", re.I)
P_VAGUE = re.compile(r"\b(later that (?:evening|night|day)|that evening|that night|earlier that day|last week|"
                     r"the next day|the following day|a few days later|recently|shortly after(?:wards)?)\b", re.I)
P_PART = re.compile(r"\b(?:on )?the (morning|afternoon|evening|night) of\b", re.I)
APPROX = re.compile(r"\b(about|around|approximately|roughly|i think|not sure)\b", re.I)
META = re.compile(r"^\s*(?:Date(?: of [a-z ]+| recorded| received| prepared)?|Date):", re.I)


@dataclass
class Event:
    id: str
    case: str
    chunk_id: str
    doc: str
    doc_type: str
    start: int
    end: int
    date: str | None          # YYYY-MM-DD
    time: str | None          # HH:MM
    original: str             # the wording in the source
    description: str          # the sentence the date came from
    certainty: str            # exact | approximate | year inferred | date inferred | vague
    reason: str = ""          # how a date was inferred
    kind: str = "event"       # event | document date
    entities: list[str] = field(default_factory=list)
    flags: list[str] = field(default_factory=list)

    def sort_key(self):
        return (self.date or "9999", self.time or "", self.doc, self.start)


def _sentences(text: str) -> list[str]:
    return [s for s in re.split(r"(?<=[.!?])\s+(?=[A-Z\[])", text) if s.strip()]


def _year_of(lines: list[str]) -> int | None:
    for ln in lines:
        m = P_DMY.search(ln)
        if m and m.group(3):
            return int(m.group(3))
        m = P_ISO.search(ln)
        if m:
            return int(m.group(1))
    return None


def extract_events(chunks: list[Chunk], docs: dict, graph=None) -> list[Event]:
    events: list[Event] = []
    by_doc: dict[str, list[Chunk]] = {}
    for c in chunks:
        by_doc.setdefault(f"{c.case}/{c.doc}", []).append(c)

    for key, cs in by_doc.items():
        cs.sort(key=lambda c: c.start)
        doc_year = _year_of(docs[key].lines) if key in docs else None
        ctx_date: date | None = None
        ctx_reason = ""
        last_time: str | None = None
        night: tuple[date, date] | None = None

        for c in cs:
            text = c.raw.strip()
            heading_night = P_NIGHT.search(c.section or "")
            if heading_night and doc_year:
                mo = MONTHS[heading_night.group(3).lower()]
                night = (date(doc_year, mo, int(heading_night.group(1))), date(doc_year, mo, int(heading_night.group(2))))
            email_hdr = re.search(r"^From:\s*(.+?)\s*<.*?^To:\s*(.+?)\s*<", text, re.M | re.S)
            units = [(ln, bool(META.match(ln)) and not email_hdr) for ln in text.splitlines() if ln.strip()]
            for line, is_meta in units:
              for sent in _sentences(line):
                  found_any = False
                  # ISO timestamps (logs, chats): exact
                  for m in P_ISO.finditer(sent):
                      d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
                      events.append(_ev(c, d.isoformat(), f"{m.group(4)}:{m.group(5)}", m.group(0), sent, "exact"))
                      found_any = True
                  if found_any:
                      continue
                  # "13 March 2026, 08:40" / "12 March"
                  spans = [m.span() for m in P_TIME_ON.finditer(sent)]
                  for m in P_TIME_ON.finditer(sent):
                      day, mon, yr = int(m.group(3)), MONTHS[m.group(4).lower()], m.group(5)
                      year = int(yr) if yr else doc_year
                      if year:
                          d = date(year, mon, day)
                          events.append(_ev(c, d.isoformat(), f"{int(m.group(1)):02d}:{m.group(2)}", m.group(0), sent,
                                            "exact" if yr else "year inferred",
                                            "" if yr else f"year {year} taken from elsewhere in the same document",
                                            "document date" if is_meta else "event"))
                          found_any = True
                          if not is_meta:
                              ctx_date, ctx_reason, last_time = d, f"date taken from '{m.group(0)}'", f"{int(m.group(1)):02d}:{m.group(2)}"
                  for m in P_DMY.finditer(sent):
                      if any(a <= m.start() < b for a, b in spans):
                          continue
                      day, mon, yr = int(m.group(1)), MONTHS[m.group(2).lower()], m.group(3)
                      year = int(yr) if yr else doc_year
                      if not year:
                          continue
                      try:
                          d = date(year, mon, day)
                      except ValueError:
                          continue
                      t = f"{int(m.group(4)):02d}:{m.group(5)}" if m.group(4) else None
                      pm = P_PM.search(sent[m.end():m.end() + 12])
                      if not t and pm:
                          h = int(pm.group(1)) % 12 + (12 if pm.group(2).lower() == "pm" else 0)
                          t = f"{h:02d}:00"
                      part = P_PART.search(sent[max(0, m.start() - 25):m.start()])
                      cert = "exact" if yr else "year inferred"
                      reason = "" if yr else f"year {year} taken from elsewhere in the same document"
                      orig = m.group(0) + (f" ({part.group(1)})" if part else "")
                      if APPROX.search(sent[max(0, m.start() - 20):m.start()]):
                          cert = "approximate"
                      ev = _ev(c, d.isoformat(), t, orig, sent, cert, reason, "document date" if is_meta else "event")
                      if part:
                          ev.flags.append(f"time given only as '{part.group(1)}'")
                      events.append(ev)
                      spans.append(m.span())
                      found_any = True
                      if not is_meta:
                          ctx_date, ctx_reason, last_time = d, f"date taken from '{m.group(0)}' earlier in this document", t
                  # bare times: "at about 01:00", "01:15 to 02:05", "Cam 1, 01:37"
                  for m in P_TIME.finditer(sent):
                      if any(a <= m.start(2) < b for a, b in spans) or P_ISO.search(sent):
                          continue
                      t = f"{int(m.group(2)):02d}:{m.group(3)}"
                      approx = bool(m.group(1)) or bool(APPROX.search(sent[max(0, m.start() - 15):m.start()]))
                      d, reason = None, ""
                      if night:
                          d = night[0] if t >= "12:00" else night[1]
                          reason = f"date from section heading 'night of {night[0].day}-{night[1].day}'"
                      elif ctx_date:
                          d = ctx_date
                          if last_time and t < last_time and last_time >= "18:00" and t < "12:00":
                              d = ctx_date + timedelta(days=1)       # crossed midnight
                              reason = ctx_reason + "; moved to the next day because the time is after midnight"
                          else:
                              reason = ctx_reason
                          ctx_date, last_time = d, t
                          ctx_reason = reason
                      orig = m.group(0).strip()
                      cert = "date inferred" if d else "vague"
                      ev = _ev(c, d.isoformat() if d else None, t, orig, sent, cert, reason or "no date stated nearby")
                      if approx:
                          ev.flags.append("approximate time")
                      if m.group(4):
                          ev.flags.append(f"time range ends {int(m.group(4)):02d}:{m.group(5)}")
                      events.append(ev)
                      found_any = True
                  # vague relative wording: kept, never placed
                  for m in P_VAGUE.finditer(sent):
                      ev = _ev(c, None, None, m.group(0), sent, "vague",
                               "relative wording; the source does not say which day or time")
                      ev.flags.append("order cannot be established")
                      events.append(ev)

    chunk_by_id = {c.id: c for c in chunks}
    if graph is not None:
        for e in events:
            desc = e.description.lower()
            ents = graph.entities_in(e.chunk_id)
            e.entities = sorted(eid for eid in ents if _named_in(graph.entities[eid], desc))
            ch = chunk_by_id.get(e.chunk_id)
            if ch and ch.speaker and re.search(r"\b(I|my|me)\b", e.description):
                sp = f"person:{ch.speaker.lower()}"
                if sp in graph.entities and sp not in e.entities:
                    e.entities.append(sp)
    for e in events:   # readable descriptions for log rows and email headers
        c = chunk_by_id.get(e.chunk_id)
        if c and c.doc.endswith(".csv") and " row: " in c.text:
            fields = [f for f in c.text.split(" row: ", 1)[1].split("; ") if not f.startswith("timestamp:")]
            e.description = f"{c.title}: " + "; ".join(fields)
        if c and e.description.startswith("Date:"):
            fm = re.search(r"From:\s*(.+?)\s*<", c.raw); tm = re.search(r"To:\s*(.+?)\s*<", c.raw)
            sm = re.search(r"Subject:\s*(.+)", c.raw)
            if fm and tm:
                e.description = f"Email from {fm.group(1)} to {tm.group(1)}" + (f", subject '{sm.group(1).strip()}'" if sm else "") + "."
                e.entities = sorted(set(e.entities) | {f"person:{fm.group(1).lower()}", f"person:{tm.group(1).lower()}"})
    _flag_conflicts(events)
    events.sort(key=Event.sort_key)
    return events


def _named_in(ent, desc: str) -> bool:
    n = ent.name.lower()
    if n in desc:
        return True
    if ent.type == "person" and "." not in n:
        return any(re.search(rf"\b{re.escape(part)}\b", desc) for part in n.split())
    return False


def _ev(c: Chunk, d, t, orig, sent, cert, reason="", kind="event") -> Event:
    eid = hashlib.sha1(f"{c.id}|{orig}|{sent[:40]}".encode()).hexdigest()[:10]
    return Event(eid, c.case, c.id, c.doc, c.doc_type, c.start, c.end, d, t, orig, sent.strip(), cert, reason, kind)


CONFLICT_TERMS = {"meet", "met", "meeting", "leav", "left", "badg", "out", "van", "arriv", "call", "alarm", "score",
                  "sign", "signed", "evaluat", "drove", "drive", "postpon"}


def _content(text: str) -> set[str]:
    return {t for t in tokenize(text) if t not in STOP and not t.isdigit() and len(t) > 2}


def _flag_conflicts(events: list[Event]) -> None:
    """Flag pairs of events from different documents that seem to describe the same thing
    but give different dates or times. A flag asks for review; it does not say which is right."""
    dated = [e for e in events if e.date and e.kind == "event" and e.doc_type not in ("messages",)]
    for i, a in enumerate(dated):
        for b in dated[i + 1:]:
            if a.doc == b.doc or a.case != b.case:
                continue
            da, db = datetime.fromisoformat(a.date), datetime.fromisoformat(b.date)
            if abs((da - db).days) > 2:
                continue
            ta, tb = _content(a.description), _content(b.description)
            jac = len(ta & tb) / max(1, len(ta | tb))
            shared_people = {x for x in set(a.entities) & set(b.entities) if x.startswith(("person:", "identifier:"))}
            shared_action = {t[:4] for t in ta} & {t[:4] for t in tb} & {t[:4] for t in CONFLICT_TERMS}
            same_thing = (shared_people and shared_action and jac >= 0.12) or jac >= 0.3
            if not same_thing:
                continue
            shared_place = {x for x in set(a.entities) & set(b.entities) if x.startswith("location:")}
            if a.date != b.date and not (shared_place or jac >= 0.3):
                continue
            if a.date != b.date:
                diff = f"different dates ({a.date} vs {b.date})"
            elif a.time and b.time and a.time != b.time:
                mins = abs((datetime.fromisoformat(f"{a.date} {a.time}") - datetime.fromisoformat(f"{b.date} {b.time}"))
                           .total_seconds()) / 60
                if mins > 90:
                    continue
                diff = f"times differ by {int(mins)} min ({a.time} vs {b.time})"
                if mins <= 5 and any("approximate" in f for f in a.flags + b.flags):
                    diff += "; minor, one source gives an approximate time"
            else:
                continue
            for x, y in ((a, b), (b, a)):
                x.flags.append(f"possible conflict with {y.doc} line {y.start}: {diff}")


def to_json(e: Event) -> dict:
    return asdict(e)
