"""Reviewer decisions (edge reviews, gap marks, investigator notes), kept in a JSON file."""
from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

DATA = Path(os.environ["FQ_DATA_DIR"]) if os.environ.get("FQ_DATA_DIR") else Path(__file__).resolve().parent.parent / "data"
_lock = threading.Lock()

EDGE_STATES = {"unreviewed", "confirmed", "rejected", "uncertain"}
GAP_STATES = {"open", "relevant", "irrelevant", "resolved"}


class Store:
    def __init__(self, path: Path = DATA / "reviews.json"):
        self.path = path
        self.data = {"edges": {}, "gaps": {}, "notes": {}}
        if path.exists():
            self.data.update(json.loads(path.read_text()))

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.data, indent=1))

    def review_edge(self, edge_id: str, status: str, note: str = "") -> dict:
        if status not in EDGE_STATES:
            raise ValueError(status)
        with _lock:
            self.data["edges"][edge_id] = {"status": status, "note": note[:500], "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
            self._save()
        return self.data["edges"][edge_id]

    def edge_status(self, edge_id: str) -> dict:
        return self.data["edges"].get(edge_id, {"status": "unreviewed"})

    def remember_gap(self, gap: dict) -> dict:
        with _lock:
            cur = self.data["gaps"].get(gap["id"])
            if not cur:
                cur = self.data["gaps"][gap["id"]] = {**gap, "status": "open"}
                self._save()
        return cur

    def mark_gap(self, gap_id: str, status: str) -> dict:
        if status not in GAP_STATES or gap_id not in self.data["gaps"]:
            raise ValueError(status)
        with _lock:
            self.data["gaps"][gap_id]["status"] = status
            self.data["gaps"][gap_id]["at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            self._save()
        return self.data["gaps"][gap_id]

    def gaps_for(self, case: str) -> list[dict]:
        return [g for g in self.data["gaps"].values() if g.get("case") == case]

    def add_note(self, case: str, text: str) -> list[dict]:
        with _lock:
            self.data["notes"].setdefault(case, []).append({"text": text[:2000], "at": time.strftime("%Y-%m-%dT%H:%M:%S")})
            self._save()
        return self.data["notes"][case]

    def notes_for(self, case: str) -> list[dict]:
        return self.data["notes"].get(case, [])
