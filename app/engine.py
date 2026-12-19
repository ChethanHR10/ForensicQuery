"""ForensicQuery engine: retrieval over fictional case files, cited answers, abstention.

Two answer modes:
  * "claude"  - top passages are sent to Claude as citable documents; Claude answers only
                from them, with native citations, and abstains when evidence is thin.
  * "offline" - no API key needed. Returns the best-matching excerpts as an extractive
                answer, with the same citation and abstention rules.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import re
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASES_DIR = ROOT / "cases"
LOG_DIR = ROOT / "logs"

MODEL = os.environ.get("FQ_MODEL", "claude-opus-5-5")
TOP_K = 8

# Retrieval thresholds for abstaining before any model call. Tuned on the demo case.
MIN_TOP_SCORE = 2.0
MIN_COVERAGE = 0.5

# --------------------------------------------------------------------------- corpus


@dataclass
class Chunk:
    id: str            # e.g. FQ-2026-031/04_badge_access_log.csv#L7
    case: str
    doc: str           # file name
    title: str         # document title
    start: int         # first line (1-based)
    end: int           # last line
    text: str
    tokens: list[str] = field(default_factory=list, repr=False)


@dataclass
class Document:
    case: str
    doc: str
    title: str
    lines: list[str]


def _doc_title(lines: list[str], fallback: str) -> str:
    for ln in lines:
        s = ln.strip()
        if s.startswith("# ") and "FICTIONAL" not in s:
            return s[2:].strip()
    return fallback


def _chunk_markdown(case: str, doc: str, title: str, lines: list[str]) -> list[Chunk]:
    chunks: list[Chunk] = []
    heading = ""
    buf: list[tuple[int, str]] = []
    table_header: str | None = None

    def flush():
        nonlocal buf
        if buf:
            text = " ".join(t.strip() for _, t in buf)
            if heading and not text.startswith("#"):
                text = f"[{heading}] {text}"
            chunks.append(Chunk(f"{case}/{doc}#L{buf[0][0]}", case, doc, title,
                                buf[0][0], buf[-1][0], text))
        buf = []

    for i, raw in enumerate(lines, start=1):
        s = raw.strip()
        if not s or "FICTIONAL DOCUMENT" in s:
            flush(); table_header = None
            continue
        if s.startswith("#"):
            flush(); table_header = None
            heading = s.lstrip("#").strip()
            continue
        if s.startswith("|"):
            # each table row becomes its own chunk, prefixed with the header row
            cells = [c.strip() for c in s.strip("|").split("|")]
            if set("".join(cells)) <= set("-: "):
                continue
            if table_header is None:
                flush(); table_header = " | ".join(cells)
                continue
            flush()
            hdr = table_header.split(" | ")
            text = "; ".join(f"{h}: {c}" for h, c in zip(hdr, cells))
            chunks.append(Chunk(f"{case}/{doc}#L{i}", case, doc, title, i, i, text))
            continue
        if s.startswith("- ") or s.startswith("[20"):
            # list items and chat lines are atomic facts
            flush(); buf = [(i, s.lstrip("- "))]; flush()
            continue
        buf.append((i, s))
    flush()
    return chunks


def _chunk_csv(case: str, doc: str, title: str, lines: list[str]) -> list[Chunk]:
    data_lines = [(i, l) for i, l in enumerate(lines, start=1) if l.strip() and not l.startswith("#")]
    if not data_lines:
        return []
    header = next(csv.reader([data_lines[0][1]]))
    chunks = []
    for i, line in data_lines[1:]:
        row = next(csv.reader([line]))
        text = "Badge log row: " + "; ".join(f"{h}: {v}" for h, v in zip(header, row))
        chunks.append(Chunk(f"{case}/{doc}#L{i}", case, doc, title, i, i, text))
    return chunks


def load_corpus(cases_dir: Path = CASES_DIR) -> tuple[dict[str, Document], list[Chunk]]:
    docs: dict[str, Document] = {}
    chunks: list[Chunk] = []
    for case_dir in sorted(p for p in cases_dir.iterdir() if p.is_dir()):
        case = case_dir.name
        for f in sorted(case_dir.iterdir()):
            if f.suffix not in (".md", ".txt", ".csv"):
                continue
            lines = f.read_text(encoding="utf-8").splitlines()
            title = _doc_title(lines, f.stem.replace("_", " "))
            if f.suffix == ".csv":
                title = next((l.lstrip("# ").strip() for l in lines
                              if l.startswith("#") and "FICTIONAL" not in l), title)
                new = _chunk_csv(case, f.name, title, lines)
            else:
                new = _chunk_markdown(case, f.name, title, lines)
            docs[f"{case}/{f.name}"] = Document(case, f.name, title, lines)
            chunks.extend(new)
    for c in chunks:
        c.tokens = tokenize(c.text + " " + c.title)
    return docs, chunks


# --------------------------------------------------------------------------- retrieval

STOP = set("""a an the of to in on at for from by with and or but is are was were be been being
do does did done have has had what when where who whom which why how that this these those it its
there their they them he she his her i we you your our any some all no not as into about over
than then so if can could would should may might will shall tell me show give list please case
file files document documents according anything something happen happened""".split())

SYNONYMS = {
    "stole": ["stolen", "missing", "theft"], "steal": ["stolen", "missing", "theft"],
    "stolen": ["missing", "theft"], "theft": ["missing", "stolen"],
    "plate": ["number", "registration"], "registration": ["plate"],
    "vehicle": ["van"], "car": ["van", "vehicle"], "van": ["vehicle"],
    "camera": ["cctv", "cam", "footage"], "cctv": ["cam", "camera", "footage"],
    "video": ["cctv", "footage"], "footage": ["cctv", "cam"],
    "badge": ["temp", "access"], "card": ["badge"], "keycard": ["badge"],
    "fingerprint": ["prints", "latent", "impressions"], "prints": ["fingerprints", "impressions"],
    "dna": ["dna"], "worth": ["value"], "cost": ["value"], "value": ["worth"],
    "guard": ["security", "menon"], "contractor": ["hvac", "brightline"],
    "alarm": ["alarm"], "tool": ["cutter", "bolt"], "lock": ["padlock"], "padlock": ["lock"],
    "suspect": ["person"], "door": ["door"],
}


def _stem(t: str) -> str:
    for suf in ("ing", "ed", "es", "s"):
        if len(t) > 4 and t.endswith(suf):
            return t[: -len(suf)]
    return t


def tokenize(text: str) -> list[str]:
    text = text.lower()
    toks = []
    for raw in re.findall(r"[a-z0-9]+(?:-[a-z0-9]+)*", text):
        toks.append(raw)
        if "-" in raw:
            toks.extend(raw.split("-"))
    return [_stem(t) for t in toks]


def query_terms(q: str) -> tuple[list[str], list[str]]:
    """Return (content terms that must be covered, expanded search terms)."""
    base = [t for t in dict.fromkeys(tokenize(q)) if len(t) > 1 and t not in STOP and _stem(t) not in STOP]
    expanded = list(base)
    for t in base:
        for s in SYNONYMS.get(t, []):
            expanded.extend(tokenize(s))
    return base, expanded


class Index:
    def __init__(self, chunks: list[Chunk], k1: float = 1.4, b: float = 0.75):
        self.chunks, self.k1, self.b = chunks, k1, b
        self.N = len(chunks)
        self.avgdl = sum(len(c.tokens) for c in chunks) / max(self.N, 1)
        self.df: dict[str, int] = {}
        for c in chunks:
            for t in set(c.tokens):
                self.df[t] = self.df.get(t, 0) + 1

    def idf(self, t: str) -> float:
        n = self.df.get(t, 0)
        return math.log(1 + (self.N - n + 0.5) / (n + 0.5))

    def score(self, terms: list[str], c: Chunk) -> float:
        dl = len(c.tokens)
        s = 0.0
        for t in set(terms):
            f = c.tokens.count(t)
            if f:
                s += self.idf(t) * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * dl / self.avgdl))
        return s

    def search(self, q: str, k: int = TOP_K, case: str | None = None):
        base, expanded = query_terms(q)
        pool = [c for c in self.chunks if case in (None, "", c.case)]
        scored = sorted(((self.score(expanded, c), c) for c in pool), key=lambda x: -x[0])
        hits, per_doc = [], {}
        for s, c in scored:  # keep the top k, at most 3 passages per document for variety
            if s <= 0 or len(hits) >= k:
                break
            if per_doc.get(c.doc, 0) < 3:
                hits.append((s, c)); per_doc[c.doc] = per_doc.get(c.doc, 0) + 1
        covered = {t for t in base if any(t in c.tokens for _, c in hits)} if base else set()
        # a term counts as covered if a synonym of it was found
        for t in base:
            if t not in covered and any(any(x in c.tokens for x in map(_stem, SYNONYMS.get(t, [])))
                                        for _, c in hits):
                covered.add(t)
        coverage = len(covered) / len(base) if base else 0.0
        missing = [t for t in base if t not in covered]
        return hits, coverage, missing


# --------------------------------------------------------------------------- answering

SYSTEM_PROMPT = """You are ForensicQuery, an assistant that helps investigators search fictional case files.

Rules:
1. Answer ONLY from the provided case documents. Never use outside knowledge or guess.
2. Cite every factual statement. Quote exact wording where it matters (times, IDs, names).
3. Keep facts and inferences apart. If you connect two facts, say it is an inference.
4. A badge, a vehicle sighting or a match is not proof of who did something. Never state or imply that a named person is guilty.
5. If the documents do not contain enough to answer, say so plainly and name what evidence is missing. Partial answers are fine if you say what is unknown.
6. Point out conflicts between documents (for example, different times) instead of silently picking one.
7. Be concise: a short direct answer, then supporting points.

Your reply MUST begin with exactly one status line, one of:
STATUS: ANSWERED      (the documents fully answer the question)
STATUS: PARTIAL       (some of it is answered, some is not in the documents)
STATUS: INSUFFICIENT  (the documents do not answer the question)
Then a blank line, then your answer."""


def _source_label(c: Chunk) -> str:
    lines = f"line {c.start}" if c.start == c.end else f"lines {c.start}-{c.end}"
    return f"{c.title} ({c.doc}, {lines})"


def _hit_json(score: float, c: Chunk) -> dict:
    return {"chunk_id": c.id, "case": c.case, "doc": c.doc, "title": c.title,
            "start": c.start, "end": c.end, "text": c.text, "score": round(score, 2)}


def _best_sentence(text: str, terms: list[str]) -> str:
    sents = re.split(r"(?<=[.!?])\s+", text)
    if len(sents) == 1:
        return text
    best = max(sents, key=lambda s: sum(t in tokenize(s) for t in set(terms)))
    return best


def answer_offline(q: str, hits, coverage, missing) -> dict:
    _, expanded = query_terms(q)
    top, seen = [], {}
    for s, c in hits:  # at most 2 excerpts per document
        if seen.get(c.doc, 0) < 2 and len(top) < 4:
            top.append((s, c)); seen[c.doc] = seen.get(c.doc, 0) + 1
    sources, segments = [], [{"text": "Most relevant evidence found in the case files (extractive mode, no AI summary):", "cites": []}]
    for n, (s, c) in enumerate(top, start=1):
        quote = _best_sentence(c.text.split("] ", 1)[-1], expanded)
        sources.append({"n": n, "chunk_id": c.id, "doc": c.doc, "title": c.title,
                        "start": c.start, "end": c.end, "quote": quote, "label": _source_label(c)})
        segments.append({"text": f"\n• {quote}", "cites": [n]})
    status = "PARTIAL"
    note = ("Extractive mode shows matching passages only. It does not draw conclusions. "
            "Set ANTHROPIC_API_KEY to get a written answer that is checked against these sources.")
    if missing:
        note = f"No passage mentions: {', '.join(missing)}. " + note
    return {"status": status, "segments": segments, "sources": sources, "note": note}


def answer_claude(q: str, hits) -> dict:
    import anthropic  # imported lazily so offline mode works without the SDK

    client = anthropic.Anthropic()
    content = []
    for s, c in hits:
        content.append({
            "type": "document",
            "source": {"type": "text", "media_type": "text/plain", "data": c.text},
            "title": _source_label(c),
            "context": f"Case {c.case}. Fictional demo document.",
            "citations": {"enabled": True},
        })
    content.append({"type": "text", "text": f"Investigator question: {q}"})

    resp = client.beta.messages.create(
        model=MODEL,
        max_tokens=16000,
        system=SYSTEM_PROMPT,
        output_config={"effort": "medium"},
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        messages=[{"role": "user", "content": content}],
    )
    if resp.stop_reason == "refusal":
        return {"status": "INSUFFICIENT", "segments": [{"text": "The model declined to answer this question.", "cites": []}],
                "sources": [], "note": "Model refusal.", "model": resp.model}

    sources: list[dict] = []
    key_to_n: dict[tuple, int] = {}
    segments = []
    for block in resp.content:
        if block.type != "text":
            continue
        cites = []
        for cit in (block.citations or []):
            idx = getattr(cit, "document_index", None)
            if idx is None or idx >= len(hits):
                continue
            c = hits[idx][1]
            key = (c.id, cit.cited_text.strip())
            if key not in key_to_n:
                key_to_n[key] = len(sources) + 1
                sources.append({"n": key_to_n[key], "chunk_id": c.id, "doc": c.doc, "title": c.title,
                                "start": c.start, "end": c.end, "quote": cit.cited_text.strip(),
                                "label": _source_label(c)})
            cites.append(key_to_n[key])
        segments.append({"text": block.text, "cites": cites})

    full = "".join(s["text"] for s in segments)
    m = re.search(r"STATUS:\s*(ANSWERED|PARTIAL|INSUFFICIENT)", full)
    status = m.group(1) if m else "PARTIAL"
    # strip the status line from the displayed text
    for s in segments:
        if "STATUS:" in s["text"]:
            s["text"] = re.sub(r"STATUS:\s*\w+\s*", "", s["text"], count=1).lstrip("\n")
            break
    if status == "ANSWERED" and not sources:
        status = "PARTIAL"  # an uncited answer is never shown as fully answered
    return {"status": status, "segments": segments, "sources": sources, "note": "", "model": resp.model}


def ask(index: Index, q: str, case: str | None = None, mode: str = "auto") -> dict:
    t0 = time.time()
    hits, coverage, missing = index.search(q, case=case)
    top_score = hits[0][0] if hits else 0.0
    use_claude = mode == "claude" or (mode == "auto" and _has_credentials())

    if not hits or top_score < MIN_TOP_SCORE or coverage < MIN_COVERAGE:
        result = {
            "status": "INSUFFICIENT",
            "segments": [{"text": "There is not enough evidence in the case files to answer this question.", "cites": []}],
            "sources": [],
            "note": (f"Retrieval gate: best match score {top_score:.1f} (needs {MIN_TOP_SCORE}), "
                     f"question terms found {coverage:.0%} (needs {MIN_COVERAGE:.0%})."
                     + (f" Not mentioned in any file: {', '.join(missing)}." if missing else "")),
            "mode": "gate",
        }
    elif use_claude:
        try:
            result = answer_claude(q, hits)
            result["mode"] = "claude"
        except Exception as e:  # network / auth problems fall back to offline answers
            result = answer_offline(q, hits, coverage, missing)
            result["mode"] = "offline"
            result["note"] = f"Claude unavailable ({type(e).__name__}); showing extractive answer. " + result["note"]
    else:
        result = answer_offline(q, hits, coverage, missing)
        result["mode"] = "offline"

    result.update({
        "question": q,
        "retrieval": {"top_score": round(top_score, 2), "coverage": round(coverage, 2), "missing_terms": missing},
        "retrieved": [_hit_json(s, c) for s, c in hits],
        "elapsed_ms": int((time.time() - t0) * 1000),
    })
    _audit(result)
    return result


def _has_credentials() -> bool:
    return bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")
                or os.environ.get("ANTHROPIC_PROFILE")
                or (Path.home() / ".config" / "anthropic").exists())


def _audit(result: dict) -> None:
    """Append-only query log, so every answer can be traced back to its sources."""
    LOG_DIR.mkdir(exist_ok=True)
    entry = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "question": result["question"], "status": result["status"],
             "mode": result["mode"], "sources": [s["chunk_id"] for s in result["sources"]]}
    with open(LOG_DIR / "queries.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")
