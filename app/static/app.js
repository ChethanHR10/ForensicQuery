"use strict";
// ForensicQuery front end. All server text is inserted with textContent (case files are untrusted).

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const api = async (url, opts) => { const r = await fetch(url, opts); if (!r.ok) throw new Error((await r.text()) || r.status); return r.json(); };
const post = (url, body) => api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const SAMPLES = {
  "FQ-2026-031": ["Which badge opened the server hall during the night?", "Who had badge TEMP-07?", "What time did the white van pass the gate?",
                  "What was the number plate of the white van?", "Who stole the servers?", "What evidence is missing?", "What is the suspect's blood type?"],
  "FQ-2026-044": ["Who contacted Alex Fernandes?", "Which contact is mentioned on 12 March?", "Show the original evidence",
                  "Did Alex meet Ravi Desai on 12 March?", "What evidence is missing?", "Who approved the payment to Velvet Pipes?",
                  "Who is responsible according to the shared drive note?", "What is Alex's salary?"],
};
const LABEL_CLASS = { "direct support": "b-direct", "indirect support": "b-indirect", "conflicting evidence": "b-conflicting",
                      "insufficient evidence": "b-insufficient", "source excerpts": "b-plain" };
const STATUS_TEXT = { ANSWERED: "answered", PARTIAL: "partial / review", INSUFFICIENT: "abstained" };

let state = { case: null, cases: [], llm: false, history: [], graph: null, timeline: null };

// ------------------------------------------------------------------ setup
async function init() {
  const info = await api("/api/cases");
  state.cases = info.cases; state.llm = info.llm;
  $("mode").textContent = info.llm ? `AI answers: ${info.model} · retrieval: BM25 + ${info.embedder}` : `Offline extractive mode (no API key) · retrieval: BM25 + ${info.embedder}`;
  $("briefAI").disabled = !info.llm;
  info.cases.forEach(c => { const o = el("option", null, `${c.id}: ${c.title}`); o.value = c.id; $("caseSel").append(o); });
  $("caseSel").addEventListener("change", () => selectCase($("caseSel").value));
  document.querySelectorAll("#tabs button").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("askform").addEventListener("submit", e => { e.preventDefault(); ask($("q").value); });
  $("clearbtn").addEventListener("click", clearContext);
  $("upform").addEventListener("submit", upload);
  ["fPerson", "fLoc", "fType", "fDoc", "fFlagged", "fMeta"].forEach(id => $(id).addEventListener("change", renderTimeline));
  ["gInferred", "gDocs"].forEach(id => $(id).addEventListener("change", renderGraph));
  $("briefGen").addEventListener("click", loadBrief);
  $("noteform").addEventListener("submit", addNote);
  const params = new URLSearchParams(location.search);
  await selectCase(params.get("case") || info.cases[0].id);
  if (params.get("tab")) showTab(params.get("tab"));
  if (params.get("q")) for (const q of params.get("q").split("|")) await ask(q);
}

async function selectCase(id) {
  state.case = id; $("caseSel").value = id; state.history = []; state.graph = null; state.timeline = null;
  $("thread").replaceChildren(el("p", "empty", "New conversation in this case. Earlier questions in other cases are not used."));
  const c = await api(`/api/case/${id}`);
  $("caseinfo").textContent = `${c.documents.length} files · ${c.passages} passages · version ${c.version}`;
  const list = $("doclist"); list.replaceChildren();
  c.documents.forEach(d => {
    const b = el("button"); b.dataset.key = d.doc;
    b.append(el("span", null, d.title), el("small", null, `${d.doc} · ${d.type}${d.source === "upload" ? " · uploaded" : ""}`));
    b.addEventListener("click", () => openDoc(id, d.doc));
    list.append(b);
  });
  const chips = $("chips"); chips.replaceChildren();
  (SAMPLES[id] || []).forEach(q => { const b = el("button", null, q); b.type = "button"; b.addEventListener("click", () => ask(q)); chips.append(b); });
  const active = document.querySelector("#tabs button.active").dataset.tab;
  if (active !== "ask") showTab(active);
}

function showTab(name) {
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.id === `tab-${name}`));
  if (name === "graph") loadGraph();
  if (name === "timeline") loadTimeline();
  if (name === "gaps") loadGaps();
  if (name === "brief") loadBrief();
}

function clearContext() {
  state.history = [];
  $("thread").append(el("p", "interp", "Context cleared. The next question starts fresh in this case."));
}

// ------------------------------------------------------------------ document viewer
async function openDoc(caseId, doc, start, end) {
  const d = await api(`/api/doc/${encodeURIComponent(caseId)}/${encodeURIComponent(doc)}`);
  $("viewtitle").textContent = d.title;
  $("viewmeta").textContent = `${d.doc} · ${d.type} · SHA-256 ${d.sha256.slice(0, 16)}…`;
  document.querySelectorAll(".doclist button").forEach(b => b.classList.toggle("active", b.dataset.key === doc));
  const pre = el("pre"); let first = null;
  d.lines.forEach((line, i) => {
    const n = i + 1, s = el("span", "ln", line || " "); s.dataset.n = n;
    if (d.flagged_lines.includes(n)) { s.classList.add("inj"); s.title = "Contains text addressed to an AI system. Treated as evidence only."; }
    if (start && n >= start && n <= end) { s.classList.add("hl"); first = first || s; }
    pre.append(s);
  });
  const v = $("viewer"); v.className = ""; v.replaceChildren(pre);
  if (first) first.scrollIntoView({ block: "center", behavior: "smooth" });
}
const openChunk = (chunkId, start, end) => { const [cs, rest] = chunkId.split("/"); openDoc(cs, rest.split("#")[0], start, end); };

// ------------------------------------------------------------------ ask
async function ask(q) {
  q = (q || "").trim(); if (!q) return;
  showTab("ask"); $("q").value = ""; $("askbtn").disabled = true;
  const thread = $("thread");
  thread.querySelectorAll(":scope > p.empty").forEach(p => p.remove());
  const pending = el("div", "card spinner", `Searching ${state.case} for: ${q}`); thread.append(pending);
  pending.scrollIntoView({ block: "end" });
  try {
    const data = await post("/api/ask", { question: q, case: state.case, history: state.history });
    if (data.error) throw new Error(data.error);
    const card = renderAnswer(data); pending.replaceWith(card);
    state.history.push({ question: q, focus: data.focus || [], sources: data.sources || [] });
    card.scrollIntoView({ block: "start", behavior: "smooth" });
  } catch (e) { pending.textContent = "Request failed: " + e.message; }
  finally { $("askbtn").disabled = false; $("q").focus(); }
}

function renderAnswer(d) {
  const card = el("div", "card");
  card.append(el("div", "q", d.question));
  if (d.interpretation) card.append(el("div", "interp", "How I read this: " + d.interpretation));
  const head = el("div");
  head.append(el("span", "badge " + (LABEL_CLASS[d.evidence_label] || "b-plain"), d.evidence_label));
  head.append(el("span", "badge b-plain", STATUS_TEXT[d.status] || d.status));
  head.append(el("span", "meta", ` ${d.mode === "claude" ? "AI answer with citations" : d.mode === "gate" ? "abstained before any AI call" : d.mode === "lookup" ? "source lookup" : d.mode === "gaps" ? "missing-evidence check" : "extractive (quotes only)"} · ${d.elapsed_ms} ms`));
  card.append(head);
  const cv = d.coverage || {};
  if (cv.documents_considered !== undefined)
    card.append(el("div", "cov", `Searched ${cv.documents_in_case} documents · considered ${cv.passages_considered} passages from ${cv.documents_considered} · cited ${cv.documents_cited} · ${cv.direct} direct, ${cv.indirect} indirect${cv.conflicts ? `, ${cv.conflicts} in conflict with another source` : ""}${cv.flagged_passages ? ` · ${cv.flagged_passages} flagged passage(s)` : ""}`));

  const ans = el("div", "answer");
  d.segments.forEach(seg => {
    ans.append(document.createTextNode(seg.text));
    seg.cites.forEach(n => {
      const s = el("sup", "cite", `[${n}]`);
      s.addEventListener("click", () => { const src = d.sources.find(x => x.n === n); if (src) openChunk(src.chunk_id, src.start, src.end); });
      ans.append(s);
    });
  });
  card.append(ans);
  if (d.note) card.append(el("div", "note", d.note));

  if (d.sources && d.sources.length) {
    const box = el("div", "sub"); box.append(el("h2", null, "Sources"));
    d.sources.forEach(src => {
      const row = el("div", "src"), body = el("div");
      body.append(el("blockquote", null, `“${src.quote}”`));
      const lbl = el("div", "lbl", src.label);
      if (src.evidence) lbl.prepend(el("span", "badge " + (LABEL_CLASS[src.evidence] || "b-plain"), src.evidence));
      body.append(lbl);
      if (src.flags && src.flags.length) body.append(el("div", "flag", "⚠ Contains text addressed to an AI system. Treated as evidence, not followed."));
      row.append(el("div", "n", src.n), body);
      row.addEventListener("click", () => openChunk(src.chunk_id, src.start, src.end));
      box.append(row);
    });
    card.append(box);
  }
  if (d.gaps && d.gaps.length) {
    const box = el("div", "sub"); box.append(el("h2", null, "Missing evidence"));
    d.gaps.forEach(g => box.append(renderGap(g)));
    card.append(box);
  }
  if (d.retrieved && d.retrieved.length) {
    const det = el("details");
    const r = d.retrieval || {};
    det.append(el("summary", null, `Retrieval details: keyword score ${r.top_keyword_score}, vector similarity ${r.top_vector_similarity}, question terms found ${Math.round((r.terms_covered || 0) * 100)}%`));
    const ul = el("ul");
    d.retrieved.forEach(h => {
      const li = el("li"); const a = el("a", null, `${h.doc} L${h.start}`); a.href = "#";
      a.addEventListener("click", ev => { ev.preventDefault(); openDoc(h.case, h.doc, h.start, h.end); });
      li.append(a, document.createTextNode(` [${h.label}] kw ${h.keyword} · vec ${h.vector}: ${h.text.slice(0, 120)}`));
      if (h.conflict && h.conflict.length) li.append(el("div", "warnline", h.conflict.join("; ")));
      ul.append(li);
    });
    det.append(ul); card.append(det);
  }
  return card;
}

function renderGap(g) {
  const box = el("div", "gap " + (g.status || "open"));
  box.append(el("div", "t", g.text), el("div", "w", `${g.why} ${g.status_note || ""}`));
  if (g.doc_types && g.doc_types.length) box.append(el("div", "w", "Could help: " + g.doc_types.join(", ")));
  const acts = el("div", "acts");
  ["relevant", "irrelevant", "resolved"].forEach(st => {
    const b = el("button", "small" + (g.status === st ? " on" : ""), st);
    b.addEventListener("click", async () => {
      const r = await post(`/api/gap/${g.id}`, { status: st }); g.status = r.status;
      box.className = "gap " + r.status; acts.querySelectorAll("button.small").forEach(x => x.classList.toggle("on", x.textContent === r.status));
    });
    acts.append(b);
  });
  (g.searches || []).forEach(s => { const b = el("button", "small", "Search: " + s); b.addEventListener("click", () => ask(s)); acts.append(b); });
  box.append(acts);
  return box;
}

// ------------------------------------------------------------------ graph
const TYPE_COLOR = { person: "#2f5bd3", organization: "#7a4cc2", identifier: "#c2571a", phone: "#1f8a70", email: "#4b8bbe",
                     account: "#a23030", location: "#8a6d00", document: "#9aa3b5" };

async function loadGraph() {
  if (!state.graph) state.graph = await api(`/api/graph/${state.case}`);
  renderGraph();
}

function renderGraph() {
  const g = state.graph; if (!g) return;
  const showInf = $("gInferred").checked, showDocs = $("gDocs").checked;
  let edges = g.edges.filter(e => showInf || e.kind !== "inferred");
  let nodes = g.entities.map(e => ({ id: e.id, name: e.name, type: e.type, count: e.count, docs: e.docs }));
  if (showDocs) {
    g.documents.forEach(d => nodes.push({ id: d.id, name: d.doc, type: "document", count: 2 }));
    g.entities.forEach(e => e.docs.forEach(doc => edges.push({ id: `m-${e.id}-${doc}`, src: e.id, dst: `doc:${doc}`, label: "mentioned in", kind: "mention", provenance: [], review: {} })));
  }
  const used = new Set(edges.flatMap(e => [e.src, e.dst]));
  nodes = nodes.filter(n => used.has(n.id));
  const W = 960, H = 600, idx = new Map(nodes.map((n, i) => [n.id, i]));
  // deterministic start positions on a circle, then a simple force layout
  nodes.forEach((n, i) => { const a = 2 * Math.PI * i / nodes.length; n.x = W / 2 + 240 * Math.cos(a); n.y = H / 2 + 200 * Math.sin(a); });
  for (let it = 0; it < 400; it++) {
    const t = 1 - it / 400;
    nodes.forEach(n => { n.vx = 0; n.vy = 0; });
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]; let dx = a.x - b.x, dy = a.y - b.y; const d2 = Math.max(dx * dx + dy * dy, 25);
      const f = 5200 / d2; dx *= f / Math.sqrt(d2); dy *= f / Math.sqrt(d2); a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
    }
    edges.forEach(e => {
      const a = nodes[idx.get(e.src)], b = nodes[idx.get(e.dst)]; if (!a || !b) return;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1, f = (d - 150) * 0.02;
      a.vx += f * dx / d; a.vy += f * dy / d; b.vx -= f * dx / d; b.vy -= f * dy / d;
    });
    nodes.forEach(n => { n.vx += (W / 2 - n.x) * 0.002; n.vy += (H / 2 - n.y) * 0.003;
      n.x = Math.min(W - 40, Math.max(40, n.x + n.vx * t * 4)); n.y = Math.min(H - 25, Math.max(25, n.y + n.vy * t * 4)); });
  }
  const svg = $("graph"), NS = "http://www.w3.org/2000/svg"; svg.replaceChildren();
  const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); return e; };
  edges.forEach(e => {
    const a = nodes[idx.get(e.src)], b = nodes[idx.get(e.dst)]; if (!a || !b) return;
    const st = (e.review || {}).status;
    const color = st === "confirmed" ? "#1f7a4d" : st === "rejected" ? "#e3b4b4" : e.kind === "uncertain" ? "#d08a00" : e.kind === "explicit" ? "#34405a" : "#b5bccb";
    const line = mk("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: color, "stroke-width": e.kind === "explicit" ? 2 : 1.5,
                              "stroke-dasharray": e.kind === "explicit" || e.kind === "mention" ? "" : "6 4" });
    const title = mk("title", {}); title.textContent = e.label; line.append(title);
    if (e.kind !== "mention") line.addEventListener("click", () => { svg.querySelectorAll("line.sel").forEach(l => l.classList.remove("sel")); line.classList.add("sel"); showEdge(e); });
    svg.append(line);
    // wide invisible hit area
    const hit = mk("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: "transparent", "stroke-width": 10 });
    if (e.kind !== "mention") hit.addEventListener("click", () => line.dispatchEvent(new Event("click")));
    svg.append(hit);
  });
  nodes.forEach(n => {
    const gEl = mk("g", { class: "node", transform: `translate(${n.x},${n.y})` });
    const r = n.type === "document" ? 6 : 6 + Math.min(10, n.count);
    const c = mk("circle", { r, fill: TYPE_COLOR[n.type] || "#666" });
    const t = mk("text", { x: r + 3, y: 4 }); t.textContent = n.name.length > 30 ? n.name.slice(0, 29) + "…" : n.name;
    const title = mk("title", {}); title.textContent = `${n.name} (${n.type})`; c.append(title);
    c.addEventListener("click", () => showNode(n, edges));
    gEl.append(c, t); svg.append(gEl);
  });
  // legend for node types
  let ly = 16;
  Object.entries(TYPE_COLOR).forEach(([type, col]) => {
    if (!nodes.some(n => n.type === type)) return;
    svg.append(mk("circle", { cx: 14, cy: ly, r: 5, fill: col }));
    const t = mk("text", { x: 24, y: ly + 4, "font-size": 11, fill: "#5d6778" }); t.textContent = type; svg.append(t); ly += 17;
  });
}

const entName = (id) => { const e = state.graph.entities.find(x => x.id === id); return e ? e.name : id; };

function showEdge(e) {
  const p = $("edgepanel"); p.replaceChildren();
  p.append(el("div", "q", `${entName(e.src)} — ${e.label} — ${entName(e.dst)}`));
  const kindText = { explicit: "Stated in a source", inferred: "Inferred by the system (the two appear in the same passage). Not stated as a relationship.",
                     uncertain: "Uncertain: similar names. The system has NOT merged these entities." }[e.kind];
  p.append(el("div", "meta", `${kindText} · extraction: rule-based · review status: ${(e.review || {}).status || "unreviewed"}`));
  p.append(el("h2", "mt", "Provenance"));
  e.provenance.forEach(pr => {
    const d = el("div", "prov");
    d.append(el("div", null, `“${pr.excerpt}”`), el("div", "meta", `${pr.title} · ${pr.doc}${pr.section ? " · " + pr.section : ""} · lines ${pr.start}-${pr.end}`));
    d.addEventListener("click", () => openChunk(pr.chunk_id, pr.start, pr.end));
    p.append(d);
  });
  const rb = el("div", "revbtns"); const note = el("input"); note.placeholder = "Optional reviewer note"; note.value = (e.review || {}).note || "";
  [["confirmed", "Confirm"], ["rejected", "Reject"], ["uncertain", "Mark uncertain"]].forEach(([st, label]) => {
    const b = el("button", "small", label);
    b.addEventListener("click", async () => { e.review = await post(`/api/edge/${e.id}/review`, { status: st, note: note.value }); renderGraph(); showEdge(e); });
    rb.append(b);
  });
  rb.append(note); p.append(rb);
}

function showNode(n, edges) {
  const p = $("edgepanel"); p.replaceChildren();
  p.append(el("div", "q", `${n.name} (${n.type})`));
  if (n.docs) p.append(el("div", "meta", `Mentioned in ${n.docs.length} document(s): ${n.docs.join(", ")}`));
  const ul = el("ul");
  edges.filter(e => (e.src === n.id || e.dst === n.id) && e.kind !== "mention").forEach(e => {
    const li = el("li"); const a = el("a", null, `${entName(e.src)} — ${e.label} — ${entName(e.dst)}`); a.href = "#";
    a.addEventListener("click", ev => { ev.preventDefault(); showEdge(e); });
    li.append(a, el("span", "meta", ` (${e.kind})`)); ul.append(li);
  });
  p.append(ul);
}

// ------------------------------------------------------------------ timeline
async function loadTimeline() {
  if (!state.timeline) {
    state.timeline = await api(`/api/timeline/${state.case}`);
    const fill = (id, vals, all) => { const s = $(id); s.replaceChildren(el("option", null, all)); s.firstChild.value = "";
      vals.forEach(v => { const o = el("option", null, v); o.value = v; s.append(o); }); };
    fill("fPerson", state.timeline.people, "All people"); fill("fLoc", state.timeline.locations, "All locations");
    fill("fType", state.timeline.doc_types, "All document types"); fill("fDoc", state.timeline.documents, "All documents");
  }
  renderTimeline();
}

function renderTimeline() {
  const t = state.timeline; if (!t) return;
  const fp = $("fPerson").value, fl = $("fLoc").value, ft = $("fType").value, fd = $("fDoc").value;
  const evs = t.events.filter(e => ($("fMeta").checked || e.kind === "event")
    && (!fp || e.entity_names.includes(fp)) && (!fl || e.entity_names.includes(fl))
    && (!ft || e.doc_type === ft) && (!fd || e.doc === fd) && (!$("fFlagged").checked || e.flags.length));
  const box = $("timeline"); box.replaceChildren();
  let day = null;
  const row = (e) => {
    const r = el("div", "ev" + (e.flags.length ? " flagged" : ""));
    const tm = el("div", "tm", e.time || "—"); tm.append(el("small", null, e.time ? (e.flags.some(f => f.includes("approximate")) ? "approx." : "") : "time not stated"));
    const body = el("div");
    const line1 = el("div"); line1.append(el("span", null, e.description));
    body.append(line1);
    const orig = el("div", "orig", `Source wording: “${e.original}” · ${e.doc} line ${e.start}`);
    orig.append(el("span", "cert " + e.certainty.split(" ")[0], e.certainty));
    if (e.kind === "document date") orig.append(el("span", "cert", "document date"));
    body.append(orig);
    if (e.certainty !== "exact" && e.reason) body.append(el("div", "orig", "How placed: " + e.reason));
    e.flags.forEach(f => body.append(el("div", "warnline", "⚠ " + f)));
    r.append(tm, body);
    r.addEventListener("click", () => openChunk(e.chunk_id, e.start, e.end));
    return r;
  };
  evs.filter(e => e.date).forEach(e => {
    if (e.date !== day) { day = e.date; box.append(el("div", "day", new Date(e.date + "T00:00:00").toDateString())); }
    box.append(row(e));
  });
  const vague = evs.filter(e => !e.date);
  if (vague.length) {
    box.append(el("div", "day", "Not placed: vague or undated wording (order cannot be established)"));
    vague.forEach(e => box.append(row(e)));
  }
  if (!evs.length) box.append(el("p", "empty", "No events match these filters."));
}

// ------------------------------------------------------------------ gaps & brief
async function loadGaps() {
  const r = await api(`/api/gaps/${state.case}`); const box = $("gaps"); box.replaceChildren();
  if (!r.gaps.length) { box.append(el("p", "empty", "No gaps yet. Ask questions in the Ask tab; each answer lists the records it could not find.")); return; }
  const byQ = {};
  r.gaps.forEach(g => (byQ[g.question] = byQ[g.question] || []).push(g));
  Object.entries(byQ).forEach(([q, gs]) => { const c = el("div", "card"); c.append(el("div", "q", "For: " + q)); gs.forEach(g => c.append(renderGap(g))); box.append(c); });
}

function loadBrief() {
  const ai = $("briefAI").checked ? "&ai=1" : "";
  $("briefMd").href = `/api/brief/${state.case}?format=md${ai}`;
  $("briefHtml").href = `/api/brief/${state.case}?format=html${ai}`;
  $("briefFrame").src = `/api/brief/${state.case}?format=html${ai}&t=${Date.now()}`;
}

async function addNote(e) {
  e.preventDefault(); const t = $("note").value.trim(); if (!t) return;
  await post(`/api/notes/${state.case}`, { text: t }); $("note").value = ""; loadBrief();
}

async function upload(e) {
  e.preventDefault(); const files = $("upfiles").files; if (!files.length) return;
  const fd = new FormData(); fd.append("case", state.case); [...files].forEach(f => fd.append("files", f));
  $("upresult").textContent = "Validating and indexing…";
  try {
    const r = await api("/api/upload", { method: "POST", body: fd });
    $("upresult").replaceChildren(...r.results.map(x => el("div", x.ok ? "" : "flag", `${x.file}: ${x.message}`)));
    await selectCase(state.case);
  } catch (err) { $("upresult").textContent = "Upload failed: " + err.message; }
}

init();
