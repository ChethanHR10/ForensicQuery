"""Ingestion: parse case files into line-numbered passages, validate uploads, track versions.

Every passage keeps its document id, section, line range and character offsets so that a
citation can always be traced back to the exact place in the original file.
"""
from __future__ import annotations

import csv
import hashlib
import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASES_DIR = Path(os.environ["FQ_CASES_DIR"]) if os.environ.get("FQ_CASES_DIR") else ROOT / "cases"

ALLOWED_EXT = {".md", ".txt", ".csv"}
MAX_UPLOAD_BYTES = 1_000_000

# Text inside evidence that looks like an instruction to an AI system. Such passages are
# flagged in the UI and fenced off in the prompt; they are evidence, never instructions.
INJECTION_PATTERNS = [
    r"ignore (?:all )?(?:previous|prior|above) instructions",
    r"\bsystem (?:note|prompt|message)\b.*\b(?:ai|assistant|model)\b",
    r"\b(?:ai|assistant|model)\b.*\b(?:must|should) (?:report|say|answer|conclude)\b",
    r"disregard (?:the|your) (?:rules|instructions)",
]


@dataclass
class Chunk:
    id: str             # "<case>/<doc>#L<start>"
    case: str
    doc: str
    title: str
    doc_type: str
    section: str
    start: int          # first line, 1-based
    end: int            # last line
    char_start: int     # offset into the document text
    char_end: int
    text: str           # passage text as indexed (may carry a context prefix)
    raw: str            # the exact original lines, for quoting
    speaker: str = ""   # author/speaker when the format states one (email From, chat, interviewee)
    flags: list[str] = field(default_factory=list)
    tokens: list[str] = field(default_factory=list, repr=False)

    def label(self) -> str:
        lines = f"line {self.start}" if self.start == self.end else f"lines {self.start}-{self.end}"
        sec = f", {self.section}" if self.section else ""
        return f"{self.title} ({self.doc}{sec}, {lines})"


@dataclass
class Document:
    case: str
    doc: str
    title: str
    doc_type: str
    lines: list[str]
    sha256: str
    source: str = "preloaded"
    added_at: str = ""

    @property
    def key(self) -> str:
        return f"{self.case}/{self.doc}"


def doc_type_for(name: str, title: str) -> str:
    s = f"{name} {title}".lower()
    for key, kind in [("email", "email"), ("message", "messages"), ("chat", "messages"),
                      ("call", "call log"), ("badge", "access log"), ("log", "log"),
                      ("cctv", "cctv index"), ("statement", "statement"), ("interview", "interview"),
                      ("forensic", "lab report"), ("incident", "report"), ("complaint", "report"),
                      ("payment", "financial record"), ("asset", "record"), ("evaluation", "record"),
                      ("note", "note")]:
        if key in s:
            return kind
    return "document"


def _title(lines: list[str], fallback: str) -> str:
    for ln in lines:
        s = ln.strip()
        if s.startswith("#") and "FICTIONAL" not in s and not s.startswith("##"):
            return s.lstrip("#").strip()
    return fallback


def _flags(text: str) -> list[str]:
    t = text.lower()
    return ["possible-instruction-injection"] if any(re.search(p, t) for p in INJECTION_PATTERNS) else []


def _doc_speaker(lines: list[str]) -> str:
    for ln in lines[:15]:
        m = re.match(r"\s*(?:Witness|Interviewee):\s*([^,]+)", ln)
        if m:
            return m.group(1).strip()
    return ""


def chunk_markdown(case: str, doc: str, title: str, dtype: str, lines: list[str]) -> list[Chunk]:
    offsets, pos = [], 0
    for ln in lines:
        offsets.append(pos); pos += len(ln) + 1
    chunks: list[Chunk] = []
    heading, section_ctx, speaker_default = "", "", _doc_speaker(lines)
    buf: list[int] = []          # line indexes (0-based)
    table_header: list[str] | None = None

    def make(idxs: list[int], text: str, speaker: str = "") -> None:
        a, b = idxs[0], idxs[-1]
        raw = "\n".join(lines[i] for i in idxs)
        prefix = f"[{heading}{(' | ' + section_ctx) if section_ctx else ''}] " if heading else ""
        who = speaker or speaker_default
        if who and who not in text and not section_ctx:
            prefix += f"[source: {who}] "
        chunks.append(Chunk(f"{case}/{doc}#L{a + 1}", case, doc, title, dtype, heading, a + 1, b + 1,
                            offsets[a], offsets[b] + len(lines[b]), prefix + text, raw,
                            speaker or speaker_default, _flags(raw)))

    def flush() -> None:
        nonlocal buf, section_ctx
        if not buf:
            return
        text = " ".join(lines[i].strip() for i in buf)
        speaker = ""
        hdr = dict(re.findall(r"^(From|To|Date|Subject):\s*(.+)$", "\n".join(lines[i].strip() for i in buf), re.M))
        if "From" in hdr:   # email header block: becomes context for the rest of the section
            frm = re.sub(r"\s*<.*?>", "", hdr["From"]).strip()
            section_ctx = f"From {frm}; To {re.sub(r'<.*?>', '', hdr.get('To', '')).strip()}; Date {hdr.get('Date', '')}"
            speaker = frm
        elif section_ctx.startswith("From "):
            speaker = section_ctx[5:].split(";")[0]
        make(buf, text, speaker)
        buf = []

    for i, rawline in enumerate(lines):
        s = rawline.strip()
        if not s or "FICTIONAL DOCUMENT" in s:
            flush(); table_header = None
            continue
        if s.startswith("#"):
            flush(); table_header = None
            heading, section_ctx = s.lstrip("#").strip(), ""
            continue
        if s.startswith("|"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if set("".join(cells)) <= set("-: "):
                continue
            if table_header is None:
                flush(); table_header = cells
                continue
            flush()
            if [h.lower() for h in table_header] == ["field", "value"]:
                text = f"{cells[0]}: {cells[1]}"
            else:
                text = "; ".join(f"{h}: {c}" for h, c in zip(table_header, cells))
            make([i], text)
            continue
        m = re.match(r"\[(20\d\d-\d\d-\d\d \d\d:\d\d)\]\s*([^:]+):\s*(.*)", s)
        if m:                                      # chat line
            flush(); make([i], s, m.group(2).strip())
            continue
        if s.startswith("- "):
            flush(); make([i], s[2:])
            continue
        buf.append(i)
    flush()
    return chunks


def chunk_csv(case: str, doc: str, title: str, dtype: str, lines: list[str]) -> list[Chunk]:
    offsets, pos = [], 0
    for ln in lines:
        offsets.append(pos); pos += len(ln) + 1
    data = [(i, l) for i, l in enumerate(lines) if l.strip() and not l.startswith("#")]
    if len(data) < 2:
        return []
    header = next(csv.reader([data[0][1]]))
    out = []
    for i, line in data[1:]:
        row = next(csv.reader([line]))
        text = f"{title} row: " + "; ".join(f"{h}: {v}" for h, v in zip(header, row) if v)
        out.append(Chunk(f"{case}/{doc}#L{i + 1}", case, doc, title, dtype, "", i + 1, i + 1,
                         offsets[i], offsets[i] + len(line), text, line, "", _flags(line)))
    return out


def parse_document(case: str, name: str, text: str, source: str = "preloaded") -> tuple[Document, list[Chunk]]:
    lines = text.splitlines()
    if name.endswith(".csv"):
        title = next((l.lstrip("# ").strip() for l in lines if l.startswith("#") and "FICTIONAL" not in l),
                     Path(name).stem.replace("_", " "))
    else:
        title = _title(lines, Path(name).stem.replace("_", " "))
    dtype = doc_type_for(name, title)
    d = Document(case, name, title, dtype, lines, hashlib.sha256(text.encode()).hexdigest(), source,
                 time.strftime("%Y-%m-%dT%H:%M:%S"))
    chunks = (chunk_csv if name.endswith(".csv") else chunk_markdown)(case, name, title, dtype, lines)
    return d, chunks


class Corpus:
    """All documents and passages, per case. Uploaded files are written into the case folder."""

    def __init__(self, cases_dir: Path = CASES_DIR):
        self.cases_dir = cases_dir
        self.docs: dict[str, Document] = {}
        self.chunks: list[Chunk] = []
        self.cases: dict[str, dict] = {}
        self.status: dict[str, str] = {}   # doc key -> indexing status
        self.load()

    def load(self) -> None:
        self.docs, self.chunks, self.cases = {}, [], {}
        for case_dir in sorted(p for p in self.cases_dir.iterdir() if p.is_dir()):
            meta_file = case_dir / "case.json"
            meta = json.loads(meta_file.read_text()) if meta_file.exists() else {}
            self.cases[case_dir.name] = {"id": case_dir.name, "title": meta.get("title", case_dir.name),
                                         "summary": meta.get("summary", "")}
            for f in sorted(case_dir.iterdir()):
                if f.suffix in ALLOWED_EXT:
                    self._add(case_dir.name, f.name, f.read_text(encoding="utf-8"),
                              "upload" if f.name.startswith("upload_") else "preloaded")

    def _add(self, case: str, name: str, text: str, source: str) -> Document:
        d, chunks = parse_document(case, name, text, source)
        self.docs[d.key] = d
        self.chunks.extend(chunks)
        self.status[d.key] = f"indexed ({len(chunks)} passages)"
        return d

    def case_docs(self, case: str) -> list[Document]:
        return [d for d in self.docs.values() if d.case == case]

    def case_chunks(self, case: str | None) -> list[Chunk]:
        return [c for c in self.chunks if case in (None, "", c.case)]

    def version(self, case: str) -> str:
        """Collection version: hash over the hashes of every document in the case."""
        h = hashlib.sha256()
        for d in sorted(self.case_docs(case), key=lambda d: d.doc):
            h.update(f"{d.doc}:{d.sha256}\n".encode())
        return h.hexdigest()[:12]

    def chunk(self, chunk_id: str) -> Chunk | None:
        return next((c for c in self.chunks if c.id == chunk_id), None)

    # ------------------------------------------------------------------ uploads
    def validate_upload(self, case: str, filename: str, data: bytes) -> tuple[bool, str, str]:
        """Returns (ok, message, safe_name)."""
        if case not in self.cases:
            return False, f"Unknown case '{case}'.", ""
        base = Path(filename or "").name
        safe = re.sub(r"[^A-Za-z0-9._-]", "_", base)[:80]
        ext = Path(safe).suffix.lower()
        if ext not in ALLOWED_EXT:
            return False, f"File type '{ext or 'none'}' is not supported. Use .md, .txt or .csv.", ""
        if not data.strip():
            return False, "The file is empty.", ""
        if len(data) > MAX_UPLOAD_BYTES:
            return False, f"The file is larger than {MAX_UPLOAD_BYTES // 1000} KB.", ""
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return False, "The file is not valid UTF-8 text.", ""
        digest = hashlib.sha256(text.encode()).hexdigest()
        dup = next((d for d in self.case_docs(case) if d.sha256 == digest), None)
        if dup:
            return False, f"Duplicate: identical content is already indexed as {dup.doc}.", ""
        name = "upload_" + safe
        if (self.cases_dir / case / name).exists():
            stem, n = Path(name).stem, 2
            while (self.cases_dir / case / f"{stem}_{n}{ext}").exists():
                n += 1
            name = f"{stem}_{n}{ext}"
        return True, "ok", name

    def add_upload(self, case: str, filename: str, data: bytes) -> dict:
        ok, msg, name = self.validate_upload(case, filename, data)
        if not ok:
            return {"ok": False, "message": msg}
        text = data.decode("utf-8")
        (self.cases_dir / case / name).write_text(text, encoding="utf-8")
        d = self._add(case, name, text, "upload")
        return {"ok": True, "message": f"Indexed {name}: {self.status[d.key]}.", "doc": name,
                "sha256": d.sha256, "version": self.version(case)}
