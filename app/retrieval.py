"""Hybrid retrieval: BM25 keyword scores + dense vector similarity, fused with reciprocal rank.

The dense side uses sentence-transformers when it is installed (FQ_EMBEDDINGS=st), otherwise a
local TF-IDF vector over words and character n-grams, which needs no download or API.
"""
from __future__ import annotations

import math
import zlib
import os
import re
from collections import Counter

import numpy as np

from ingest import Chunk

STOP = set("""a an the of to in on at for from by with and or but is are was were be been being
do does did done have has had what when where who whom which why how that this these those it its
there their they them he she his her i we you your our any some all no not as into about over
than then so if can could would should may might will shall tell me show give list please case
file files document documents according anything something happen happened any one also more
him us my mine""".split())

SYNONYMS = {
    "stole": ["stolen", "missing", "theft"], "steal": ["stolen", "missing", "theft"],
    "stolen": ["missing", "theft"], "theft": ["missing", "stolen"],
    "plate": ["number", "registration"], "registration": ["plate"],
    "vehicle": ["van"], "car": ["van", "vehicle"], "van": ["vehicle"],
    "camera": ["cctv", "cam", "footage"], "cctv": ["cam", "camera", "footage"],
    "video": ["cctv", "footage"], "footage": ["cctv", "cam"],
    "badge": ["access"], "card": ["badge"], "keycard": ["badge"],
    "fingerprint": ["prints", "latent", "impressions"], "prints": ["fingerprints", "impressions"],
    "worth": ["value", "amount"], "cost": ["value", "amount"], "value": ["worth", "amount"],
    "guard": ["security"], "contractor": ["hvac", "brightline"],
    "tool": ["cutter", "bolt"], "lock": ["padlock"], "padlock": ["lock"],
    "contact": ["call", "email", "called", "caller", "callee"], "contacted": ["call", "email", "caller", "callee", "called"],
    "phone": ["call", "mobile", "caller"], "call": ["caller", "callee", "called"], "called": ["caller", "callee", "call"],
    "meet": ["meeting", "met"], "meeting": ["meet", "met"], "met": ["meet", "meeting"],
    "paid": ["payment", "payee"], "payment": ["payee", "paid", "advance"], "money": ["payment", "amount"],
    "bribe": ["payment", "gift"], "leave": ["left", "out", "exit", "leaving"], "left": ["leave", "out", "leaving"],
    "open": ["in", "entered", "granted", "access"], "opened": ["in", "entered", "granted", "access"],
    "recording": ["footage", "recorded", "signal"], "record": ["footage", "recorded"],
    "why": [], "reason": ["because"], "change": ["changed", "updated", "revised"],
    "enter": ["in", "entered", "granted"], "entered": ["in", "granted"], "arrive": ["arrived", "in", "pass", "drive"], "score": ["scores", "evaluation"], "changed": ["updated", "revised"],
}

_MONTHS = "january february march april may june july august september october november december".split()


def _stem(t: str) -> str:
    for suf in ("ing", "ed", "es", "s"):
        if len(t) > 4 and t.endswith(suf):
            return t[: -len(suf)]
    return t


def tokenize(text: str) -> list[str]:
    toks = []
    for raw in re.findall(r"[a-z0-9]+(?:-[a-z0-9]+)*", text.lower()):
        toks.append(raw)
        if "-" in raw:
            toks.extend(raw.split("-"))
    return [_stem(t) for t in toks]


def query_terms(q: str) -> tuple[list[str], list[str]]:
    """(content terms the evidence must cover, expanded search terms)."""
    base = [t for t in dict.fromkeys(tokenize(q)) if len(t) > 1 and t not in STOP and _stem(t) not in STOP]
    expanded = list(base)
    raw_words = re.findall(r"[a-z0-9]+", q.lower())
    for t in dict.fromkeys(base + raw_words):
        for s in SYNONYMS.get(t, []):
            expanded.extend(tokenize(s))
    return base, expanded


# --------------------------------------------------------------------------- dense vectors

class TfidfEmbedder:
    """Sparse-to-dense TF-IDF over word unigrams and character 3/4-grams (hashed to 4096 dims)."""
    name = "tfidf-char-ngram (local)"
    DIM = 4096

    def _feats(self, text: str) -> Counter:
        words = [w for w in tokenize(text) if w not in STOP]
        feats = Counter(f"w:{w}" for w in words)
        for w in words:
            w = f" {w} "
            for n in (3, 4):
                feats.update(f"c:{w[i:i + n]}" for i in range(len(w) - n + 1))
        return feats

    def fit(self, texts: list[str]) -> None:
        df = Counter()
        self._docs = [self._feats(t) for t in texts]
        for f in self._docs:
            df.update(f.keys())
        n = len(texts)
        self.idf = {k: math.log((1 + n) / (1 + v)) + 1 for k, v in df.items()}

    def _vec(self, feats: Counter) -> np.ndarray:
        v = np.zeros(self.DIM, dtype=np.float32)
        for k, tf in feats.items():
            v[zlib.crc32(k.encode()) % self.DIM] += (1 + math.log(tf)) * self.idf.get(k, 0.0)
        nrm = np.linalg.norm(v)
        return v / nrm if nrm else v

    def matrix(self) -> np.ndarray:
        return np.vstack([self._vec(f) for f in self._docs]) if self._docs else np.zeros((0, self.DIM))

    def encode_query(self, q: str) -> np.ndarray:
        return self._vec(self._feats(q))


class STEmbedder:
    name = "sentence-transformers all-MiniLM-L6-v2"

    def __init__(self):
        from sentence_transformers import SentenceTransformer  # optional dependency
        self.model = SentenceTransformer("all-MiniLM-L6-v2")

    def fit(self, texts: list[str]) -> None:
        self._m = self.model.encode(texts, normalize_embeddings=True)

    def matrix(self) -> np.ndarray:
        return np.asarray(self._m)

    def encode_query(self, q: str) -> np.ndarray:
        return self.model.encode([q], normalize_embeddings=True)[0]


def make_embedder():
    if os.environ.get("FQ_EMBEDDINGS") == "st":
        try:
            return STEmbedder()
        except Exception:
            pass
    return TfidfEmbedder()


# --------------------------------------------------------------------------- index

class Index:
    def __init__(self, chunks: list[Chunk], k1: float = 1.4, b: float = 0.75):
        self.chunks, self.k1, self.b = chunks, k1, b
        for c in chunks:
            c.tokens = tokenize(c.text + " " + c.title)
        self.N = len(chunks)
        self.avgdl = sum(len(c.tokens) for c in chunks) / max(self.N, 1)
        self.df: Counter = Counter()
        for c in chunks:
            self.df.update(set(c.tokens))
        self.embedder = make_embedder()
        self.embedder.fit([c.text for c in chunks])
        self.M = self.embedder.matrix()

    def idf(self, t: str) -> float:
        n = self.df.get(t, 0)
        return math.log(1 + (self.N - n + 0.5) / (n + 0.5))

    def bm25(self, terms: list[str], c: Chunk) -> float:
        dl, s = len(c.tokens), 0.0
        for t in set(terms):
            f = c.tokens.count(t)
            if f:
                s += self.idf(t) * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * dl / self.avgdl))
        return s

    def search(self, q: str, case: str | None = None, k: int = 8, per_doc: int = 3,
               boost_terms: list[str] | None = None) -> dict:
        base, expanded = query_terms(q)
        if boost_terms:
            expanded = expanded + boost_terms
        pool = [i for i, c in enumerate(self.chunks) if case in (None, "", c.case)]
        if not pool:
            return {"hits": [], "coverage": 0.0, "missing": base, "top_bm25": 0.0, "top_dense": 0.0, "base": base}
        bm = {i: self.bm25(expanded, self.chunks[i]) for i in pool}
        qv = self.embedder.encode_query(q + " " + " ".join(boost_terms or []))
        dense = {i: float(self.M[i] @ qv) for i in pool}
        bm_rank = {i: r for r, i in enumerate(sorted(pool, key=lambda i: -bm[i]))}
        de_rank = {i: r for r, i in enumerate(sorted(pool, key=lambda i: -dense[i]))}
        fused = {i: 1 / (60 + bm_rank[i]) + 1 / (60 + de_rank[i]) for i in pool}

        hits, used = [], Counter()
        for i in sorted(pool, key=lambda i: -fused[i]):
            if len(hits) >= k:
                break
            c = self.chunks[i]
            if bm[i] <= 0 and dense[i] < 0.12:
                continue
            if used[c.doc] < per_doc:
                hits.append({"chunk": c, "bm25": bm[i], "dense": dense[i], "score": fused[i]})
                used[c.doc] += 1

        covered = set()
        for t in base:
            alts = {t, *map(_stem, SYNONYMS.get(t, []))}
            if any(alts & set(h["chunk"].tokens) for h in hits):
                covered.add(t)
        coverage = len(covered) / len(base) if base else 0.0
        return {"hits": hits, "coverage": coverage, "missing": [t for t in base if t not in covered],
                "top_bm25": max((h["bm25"] for h in hits), default=0.0),
                "top_dense": max((h["dense"] for h in hits), default=0.0), "base": base}
