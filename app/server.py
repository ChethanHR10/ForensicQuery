"""ForensicQuery web server.  Run:  python app/server.py   then open http://localhost:5050"""
from __future__ import annotations

import os
from pathlib import Path


def _load_dotenv() -> None:
    """Load KEY=VALUE lines from the project's .env without overriding variables already set."""
    env = Path(__file__).resolve().parent.parent / ".env"
    if not env.is_file():
        return
    for line in env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and value and key not in os.environ:
            os.environ[key] = value


_load_dotenv()

# Sibling modules (core, brief, ...) live next to this file; hosts such as Vercel import it as app/server.py.
import sys  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parent))

if os.environ.get("VERCEL"):
    # Serverless: the deployment bundle is read-only, so case files, reviews and logs live in /tmp.
    # /tmp is per instance and temporary: uploads and reviews last only while the instance is warm.
    import shutil  # noqa: E402
    _tmp = Path("/tmp/forensicquery")
    if not (_tmp / "cases").exists():
        shutil.copytree(Path(__file__).resolve().parent.parent / "cases", _tmp / "cases")
    os.environ.setdefault("FQ_CASES_DIR", str(_tmp / "cases"))
    os.environ.setdefault("FQ_DATA_DIR", str(_tmp / "data"))

from flask import Flask, Response, abort, jsonify, request, send_from_directory

import brief
from core import ForensicQuery
from store import EDGE_STATES, GAP_STATES

app = Flask(__name__, static_folder="static")
app.config["MAX_CONTENT_LENGTH"] = 2_000_000
FQ = ForensicQuery()


def _case(case: str) -> str:
    if case not in FQ.corpus.cases:
        abort(404, "unknown case")
    return case


@app.get("/")
def home():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/cases")
def cases():
    return jsonify({"cases": [{**c, "documents": len(FQ.corpus.case_docs(c["id"])), "version": FQ.corpus.version(c["id"])}
                              for c in FQ.corpus.cases.values()],
                    "llm": FQ.llm_available(), "model": os.environ.get("FQ_MODEL", "claude-opus-5-5"),
                    "embedder": FQ.index.embedder.name})


@app.get("/api/case/<case>")
def case_info(case):
    _case(case)
    return jsonify({**FQ.corpus.cases[case], "version": FQ.corpus.version(case),
                    "documents": [{"doc": d.doc, "title": d.title, "type": d.doc_type, "sha256": d.sha256,
                                   "source": d.source, "added_at": d.added_at, "status": FQ.corpus.status.get(d.key, "")}
                                  for d in FQ.corpus.case_docs(case)],
                    "passages": len(FQ.corpus.case_chunks(case))})


@app.get("/api/doc/<case>/<doc>")
def get_doc(case, doc):
    d = FQ.corpus.docs.get(f"{_case(case)}/{doc}")
    if not d:
        abort(404)
    flagged = [c.start for c in FQ.corpus.case_chunks(case) if c.doc == doc and c.flags]
    return jsonify({"case": d.case, "doc": d.doc, "title": d.title, "type": d.doc_type, "lines": d.lines,
                    "sha256": d.sha256, "flagged_lines": flagged})


@app.post("/api/ask")
def ask():
    body = request.get_json(force=True) or {}
    q = (body.get("question") or "").strip()
    case = _case(body.get("case") or "")
    if not q or len(q) > 500:
        return jsonify({"error": "Ask a question of up to 500 characters."}), 400
    history = body.get("history") or []
    if not isinstance(history, list):
        history = []
    mode = body.get("mode") if body.get("mode") in ("auto", "offline", "claude") else "auto"
    return jsonify(FQ.ask(q, case, history[-6:], mode))


@app.get("/api/graph/<case>")
def graph(case):
    return jsonify(FQ.graph_view(_case(case)))


@app.post("/api/edge/<edge_id>/review")
def review_edge(edge_id):
    body = request.get_json(force=True) or {}
    if body.get("status") not in EDGE_STATES or edge_id not in FQ.graph.edges:
        return jsonify({"error": "bad request"}), 400
    return jsonify(FQ.store.review_edge(edge_id, body["status"], body.get("note", "")))


@app.get("/api/timeline/<case>")
def timeline(case):
    return jsonify(FQ.timeline_view(_case(case)))


@app.get("/api/gaps/<case>")
def gaps(case):
    return jsonify({"gaps": FQ.store.gaps_for(_case(case))})


@app.post("/api/gap/<gap_id>")
def mark_gap(gap_id):
    body = request.get_json(force=True) or {}
    try:
        return jsonify(FQ.store.mark_gap(gap_id, body.get("status")))
    except ValueError:
        return jsonify({"error": "bad request"}), 400


@app.post("/api/notes/<case>")
def add_note(case):
    text = ((request.get_json(force=True) or {}).get("text") or "").strip()
    if not text:
        return jsonify({"error": "empty note"}), 400
    return jsonify({"notes": FQ.store.add_note(_case(case), text)})


@app.post("/api/upload")
def upload():
    case = _case(request.form.get("case", ""))
    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "No files"}), 400
    results = [{"file": f.filename, **FQ.corpus.add_upload(case, f.filename, f.read())} for f in files]
    if any(r["ok"] for r in results):
        FQ.rebuild()
    return jsonify({"results": results, "version": FQ.corpus.version(case)})


@app.get("/api/brief/<case>")
def get_brief(case):
    b = brief.build(FQ, _case(case), ai_summary=request.args.get("ai") == "1")
    fmt = request.args.get("format", "json")
    if fmt == "md":
        return Response(brief.to_markdown(b), mimetype="text/markdown",
                        headers={"Content-Disposition": f"attachment; filename=brief-{case}-{b['collection_version']}.md"})
    if fmt == "html":
        return Response(brief.to_html(b), mimetype="text/html")
    return jsonify(b)


if __name__ == "__main__":
    app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 5050)), debug=False)
