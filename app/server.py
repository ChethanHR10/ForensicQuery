"""ForensicQuery web server. Run: python app/server.py  then open http://localhost:5050"""
from __future__ import annotations

import os
from flask import Flask, jsonify, request, send_from_directory, abort

import engine

app = Flask(__name__, static_folder="static")
DOCS, CHUNKS = engine.load_corpus()
INDEX = engine.Index(CHUNKS)


@app.get("/")
def home():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/status")
def status():
    return jsonify({
        "cases": sorted({d.case for d in DOCS.values()}),
        "documents": [{"key": k, "case": d.case, "doc": d.doc, "title": d.title} for k, d in DOCS.items()],
        "chunks": len(CHUNKS),
        "llm": engine._has_credentials(),
        "model": engine.MODEL,
    })


@app.get("/api/doc/<case>/<doc>")
def get_doc(case: str, doc: str):
    d = DOCS.get(f"{case}/{doc}")
    if not d:
        abort(404)
    return jsonify({"case": d.case, "doc": d.doc, "title": d.title, "lines": d.lines})


@app.post("/api/ask")
def ask():
    body = request.get_json(force=True) or {}
    q = (body.get("question") or "").strip()
    if not q:
        return jsonify({"error": "Empty question"}), 400
    if len(q) > 500:
        return jsonify({"error": "Question too long"}), 400
    mode = body.get("mode", "auto")
    if mode not in ("auto", "offline", "claude"):
        mode = "auto"
    return jsonify(engine.ask(INDEX, q, case=body.get("case") or None, mode=mode))


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5050)), debug=False)
