"use strict";
// ForensicQuery front end.
// Rule: every string that comes from the server or a case file is inserted with textContent (case files are untrusted).
// Motion: gesture-driven movement uses the Spring class below (interruptible, velocity handoff, reduced-motion aware).

// ================================================================== utilities
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const btn = (cls, text, onClick, attrs = {}) => { const b = el("button", cls, text); b.type = "button"; if (onClick) b.addEventListener("click", onClick); Object.entries(attrs).forEach(([k, v]) => b.setAttribute(k, v)); return b; };
const api = async (url, opts) => { const r = await fetch(url, opts); if (!r.ok) throw new Error((await r.text()).slice(0, 200) || String(r.status)); return r.json(); };
const post = (url, body) => api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
const SHEET = matchMedia("(max-width: 700px)");
const DRAWER = matchMedia("(max-width: 960px)");

function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), 2600);
}

// ================================================================== motion
// A damped spring described the way Apple describes it: `response` (seconds, roughly the period)
// and `damping` (1 = critically damped, < 1 = some bounce). Each call to `to()` starts from the
// live value and keeps the current velocity, so a running animation can be grabbed or retargeted.
const MOTION = {
  press:     { response: 0.18, damping: 1 },
  popover:   { response: 0.26, damping: 0.95 },
  inspector: { response: 0.34, damping: 0.92 },
  sheet:     { response: 0.30, damping: 0.88 },
  dismiss:   { response: 0.28, damping: 1 },
  node:      { response: 0.40, damping: 0.95 },
  viewport:  { response: 0.42, damping: 1 },
};

class Spring {
  constructor(value, onUpdate, opts = {}) {
    this.value = value; this.target = value; this.velocity = 0; this.onUpdate = onUpdate;
    this.opts = { ...MOTION.inspector, precision: 0.05, ...opts }; this.raf = 0; this.onRest = null;
    this.tick = this.tick.bind(this);
  }
  get moving() { return !!this.raf; }
  stop() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; this.velocity = 0; this.target = this.value; }
  set(v) { this.stop(); this.value = this.target = v; this.onUpdate(v); }
  to(target, { velocity, onRest, ...opts } = {}) {
    this.target = target; this.onRest = onRest || null;
    if (velocity !== undefined) this.velocity = velocity;
    Object.assign(this.opts, opts);
    if (REDUCED.matches) { this.set(target); this.onRest && this.onRest(); return; }
    if (!this.raf) { this.last = performance.now(); this.raf = requestAnimationFrame(this.tick); }
  }
  tick(now) {
    const dt = Math.min(0.064, (now - this.last) / 1000); this.last = now;
    const { response, damping, precision } = this.opts;
    const k = (2 * Math.PI / response) ** 2, c = 4 * Math.PI * damping / response;
    const steps = Math.max(1, Math.ceil(dt / 0.004)), h = dt / steps;
    for (let i = 0; i < steps; i++) { const a = -k * (this.value - this.target) - c * this.velocity; this.velocity += a * h; this.value += this.velocity * h; }
    if (Math.abs(this.value - this.target) < precision && Math.abs(this.velocity) < precision * 10) {
      this.value = this.target; this.velocity = 0; this.raf = 0; this.onUpdate(this.value);
      const r = this.onRest; this.onRest = null; r && r(); return;
    }
    this.onUpdate(this.value); this.raf = requestAnimationFrame(this.tick);
  }
}

// Where a flick would come to rest (UIScrollView-style deceleration).
const project = (velocity, rate = 0.998) => (velocity / 1000) * rate / (1 - rate);
// Resistance past an edge: moves less the further you pull, never stops completely.
const rubber = (over, dim) => (1 - 1 / (Math.abs(over) * 0.55 / dim + 1)) * dim * Math.sign(over);

class VelocityTracker {
  constructor() { this.s = []; }
  add(x, y) { const t = performance.now(); this.s.push({ x, y, t }); while (this.s.length > 2 && t - this.s[0].t > 100) this.s.shift(); }
  get() {
    if (this.s.length < 2) return { x: 0, y: 0 };
    const a = this.s[0], b = this.s[this.s.length - 1], dt = (b.t - a.t) / 1000 || 1;
    if (performance.now() - b.t > 80) return { x: 0, y: 0 };     // pointer paused before release
    return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
  }
}
const DRAG_SLOP = 8;

// ================================================================== app state
const SAMPLES = {
  "FQ-2026-031": [
    ["Which badge opened the server hall during the night?", "Access log lookup"],
    ["Who had badge TEMP-07?", "Follows the badge to a person"],
    ["What time did the white van pass the gate?", "Two sources disagree"],
    ["What was the number plate of the white van?", "Partly unreadable in the evidence"],
    ["Who stole the servers?", "The files cannot answer this"],
    ["What evidence is missing?", "Missing-evidence check"],
    ["What is the suspect's blood type?", "Should abstain"],
  ],
  "FQ-2026-044": [
    ["Who contacted Alex Fernandes?", "Emails and call log"],
    ["Which contact is mentioned on 12 March?", "Follow-up: keeps the context"],
    ["Show the original evidence", "Follow-up: source lookup"],
    ["Did Alex meet Ravi Desai on 12 March?", "Conflicting accounts"],
    ["What evidence is missing?", "Missing-evidence check"],
    ["Who approved the payment to Velvet Pipes?", "Payment records"],
    ["Who is responsible according to the shared drive note?", "Contains text aimed at an AI"],
    ["What is Alex's salary?", "Should abstain"],
  ],
};
const VIEWS = { overview: "Overview", ask: "Ask ForensicQuery", library: "Evidence library", graph: "Evidence graph",
                timeline: "Timeline", gaps: "Missing evidence", brief: "Investigation brief" };
const EV_CLASS = { "direct support": "ev-direct", "indirect support": "ev-indirect", "conflicting evidence": "ev-conflict",
                   "insufficient evidence": "ev-insuff", "source excerpts": "ev-plain" };
const STATUS_TEXT = { ANSWERED: "Answered", PARTIAL: "Partial · requires human review", INSUFFICIENT: "Abstained" };
const MODE_TEXT = { claude: "AI answer, checked against sources", gate: "Abstained before any AI call", lookup: "Source lookup",
                    gaps: "Missing-evidence check", offline: "Extractive: quotes only", extractive: "Extractive: quotes only" };
const NODE_TYPES = ["person", "organization", "identifier", "phone", "email", "account", "location", "document"];

const state = {
  case: null, cases: [], caseInfo: null, llm: false, model: "", embedder: "",
  view: "overview", history: [], turns: [], graph: null, timeline: null, gaps: [], docs: new Map(), libDoc: null,
};
const evBadge = (label) => el("span", "ev-badge " + (EV_CLASS[label] || "ev-plain"), label || "source excerpts");

// ================================================================== startup
async function init() {
  wireShell();
  const info = await api("/api/cases");
  Object.assign(state, { cases: info.cases, llm: info.llm, model: info.model, embedder: info.embedder });
  const mode = $("mode"); mode.replaceChildren();
  if (info.llm) mode.append(el("b", null, "AI answers on"), document.createTextNode(` · ${info.model} with citations · retrieval BM25 + ${info.embedder}`));
  else mode.append(el("b", null, "Offline extractive mode"), document.createTextNode(` · no API key, quotes only · retrieval BM25 + ${info.embedder}`));
  $("briefAI").disabled = !info.llm;
  if (!info.llm) $("briefAI").parentElement.title = "Needs an Anthropic API key";
  info.cases.forEach(c => { const o = el("option", null, c.id); o.value = c.id; $("caseSel").append(o); });

  const p = new URLSearchParams(location.search);
  const startCase = info.cases.some(c => c.id === p.get("case")) ? p.get("case") : info.cases[0].id;
  await selectCase(startCase, { keepView: true });
  const v = p.get("view") || p.get("tab");
  showView(v && VIEWS[v] ? v : (p.get("q") ? "ask" : "overview"));
  if (p.get("q")) for (const q of p.get("q").split("|")) await ask(q);
}

function wireShell() {
  document.querySelectorAll(".nav-item").forEach(b => b.addEventListener("click", () => { showView(b.dataset.view); closeDrawer(); }));
  document.querySelectorAll("[data-goto]").forEach(b => b.addEventListener("click", () => showView(b.dataset.goto)));
  $("caseSel").addEventListener("change", () => selectCase($("caseSel").value));
  $("askform").addEventListener("submit", e => { e.preventDefault(); ask($("q").value); });
  $("q").addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask($("q").value); } });
  $("q").addEventListener("input", autoGrow);
  $("clearbtn").addEventListener("click", clearContext);
  $("upform").addEventListener("submit", upload);
  $("upfiles").addEventListener("change", () => { const n = $("upfiles").files.length; $("upLabel").textContent = n ? plural(n, "file") + " selected" : "Choose files…"; });
  $("libSearch").addEventListener("input", debounce(renderLibrary, 140));
  $("libType").addEventListener("change", renderLibrary);
  ["fPerson", "fLoc", "fType", "fDoc", "fFlagged", "fMeta"].forEach(id => $(id).addEventListener("change", renderTimeline));
  ["rangeA", "rangeB"].forEach(id => $(id).addEventListener("input", onRange));
  ["gInferred", "gDocs"].forEach(id => $(id).addEventListener("change", () => buildGraph({ keepView: true })));
  $("gSearch").addEventListener("input", debounce(graphSearch, 100));
  $("gViewCanvas").addEventListener("click", () => setGraphMode("canvas"));
  $("gViewList").addEventListener("click", () => setGraphMode("list"));
  $("gZoomIn").addEventListener("click", () => zoomBy(1.3));
  $("gZoomOut").addEventListener("click", () => zoomBy(1 / 1.3));
  $("gFit").addEventListener("click", () => fitGraph(true));
  $("gReset").addEventListener("click", resetLayout);
  $("briefGen").addEventListener("click", loadBrief);
  $("briefAI").addEventListener("change", loadBrief);
  $("noteform").addEventListener("submit", addNote);
  $("themeBtn").addEventListener("click", cycleTheme);
  $("menuBtn").addEventListener("click", openDrawer);
  $("scrim").addEventListener("click", () => { if (drawer.open) closeDrawer(); else closeInspector(); });
  $("inspClose").addEventListener("click", () => closeInspector());
  $("cmdOpen").addEventListener("click", openCmd);
  $("cmdKbd").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
  document.addEventListener("keydown", onGlobalKey);
  wireInspectorGesture();
  updateThemeLabel();
}

function onGlobalKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); cmd.open ? closeCmd() : openCmd(); return; }
  if (e.key === "Escape") {
    if (cmd.open) { closeCmd(); return; }
    if (insp.open) { closeInspector(); return; }
    if (drawer.open) { closeDrawer(); return; }
  }
  if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); showView("ask"); $("q").focus(); }
}

function syncUrl() {
  const p = new URLSearchParams(); p.set("case", state.case); if (state.view !== "overview") p.set("view", state.view);
  history.replaceState(null, "", "?" + p.toString());
}

// ================================================================== theme
function cycleTheme() {
  const cur = document.documentElement.dataset.theme || "system";
  const next = { system: "light", light: "dark", dark: "system" }[cur];
  if (next === "system") { delete document.documentElement.dataset.theme; localStorage.removeItem("fq-theme"); }
  else { document.documentElement.dataset.theme = next; localStorage.setItem("fq-theme", next); }
  updateThemeLabel();
}
function updateThemeLabel() { $("themeLabel").textContent = "Theme: " + (document.documentElement.dataset.theme || "system"); }

// ================================================================== mobile navigation drawer
const drawer = { open: false, spring: null };
function drawerSpring() {
  if (!drawer.spring) drawer.spring = new Spring(1, p => {
    $("sidebar").style.transform = `translate3d(${-102 * p}%,0,0)`;
    if (!insp.open) { $("scrim").style.opacity = String(1 - p); }
  }, { precision: 0.002 });
  return drawer.spring;
}
function openDrawer() {
  if (!DRAWER.matches) return;
  drawer.open = true; const sb = $("sidebar"); sb.classList.add("moving", "open");
  $("scrim").hidden = false; $("menuBtn").setAttribute("aria-expanded", "true");
  drawerSpring().to(0, MOTION.inspector);
  setTimeout(() => sb.querySelector(".nav-item[aria-current=page]")?.focus(), 30);
}
function closeDrawer() {
  if (!drawer.open) return;
  drawer.open = false; $("menuBtn").setAttribute("aria-expanded", "false");
  drawerSpring().to(1, { ...MOTION.dismiss, onRest: () => { $("sidebar").classList.remove("moving", "open"); if (!insp.open || !SHEET.matches) $("scrim").hidden = true; } });
}
DRAWER.addEventListener("change", () => { if (!DRAWER.matches) { drawer.open = false; $("sidebar").style.transform = ""; $("sidebar").classList.remove("open", "moving"); if (!insp.open) $("scrim").hidden = true; } });

// ================================================================== views and cases
function showView(name) {
  if (!VIEWS[name]) name = "overview";
  state.view = name;
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === `view-${name}`));
  document.querySelectorAll(".nav-item").forEach(b => b.dataset.view === name ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  $("viewTitle").textContent = VIEWS[name];
  document.title = `${VIEWS[name]} · ${state.case || ""} · ForensicQuery`;
  syncUrl();
  if (name === "overview") renderOverview();
  if (name === "library") renderLibrary();
  if (name === "graph") loadGraph();
  if (name === "timeline") loadTimeline();
  if (name === "gaps") loadGaps();
  if (name === "brief") loadBrief();
}

async function selectCase(id, { keepView } = {}) {
  state.case = id; $("caseSel").value = id;
  Object.assign(state, { history: [], turns: [], graph: null, timeline: null, gaps: [], libDoc: null });
  closeInspector(true);
  setIndexState("Loading case…", true);
  const c = await api(`/api/case/${encodeURIComponent(id)}`);
  state.caseInfo = c;
  $("caseTitle").textContent = c.title;
  setIndexState(`${plural(c.documents.length, "document")} indexed · ${c.passages} passages`);
  const types = [...new Set(c.documents.map(d => d.type))].sort();
  $("libType").replaceChildren(new Option("All types", ""), ...types.map(t => new Option(t, t)));
  $("libSearch").value = "";
  $("libReader").replaceChildren(emptyState("Select a document", "Pick a file to read it. Search hits and cited passages are highlighted with their line numbers."));
  $("library").classList.remove("reading");
  renderWelcome(); renderChips(); updateScope();
  refreshGapCount();
  if (!keepView) showView(state.view);
}

function setIndexState(text, busy) { const s = $("indexState"); s.textContent = text; s.classList.toggle("busy", !!busy); }
function emptyState(title, text) { const d = el("div", "empty-state"); d.append(el("h3", null, title), el("p", null, text)); return d; }

// ================================================================== overview
async function renderOverview() {
  const c = state.caseInfo; if (!c) return;
  $("ovCaseId").textContent = `${c.id} · fictional case`;
  $("ovTitle").textContent = c.title;
  $("ovSummary").textContent = c.summary || "";
  const stats = $("ovStats"); stats.replaceChildren();
  const stat = (n, label) => { const d = el("div", "stat"); d.append(el("b", null, String(n)), el("span", null, label)); stats.append(d); return d; };
  stat(c.documents.length, "documents indexed"); stat(c.passages, "passages");
  const sEnt = stat("…", "entities"), sEv = stat("…", "dated events"), sGap = stat("…", "open gaps");

  // recent activity
  const rec = $("ovRecent"); rec.replaceChildren();
  if (state.turns.length) {
    state.turns.slice(-4).reverse().forEach(t => {
      const b = btn("recent", null, () => { showView("ask"); revealTurn(t); });
      const m = el("div", "m"); m.append(evBadge(t.data.evidence_label), el("span", "status-chip", STATUS_TEXT[t.data.status] || t.data.status));
      b.append(el("div", "q", t.data.question), m); rec.append(b);
    });
  } else {
    rec.append(el("p", "empty-line", "No questions yet in this case. Start with one of these:"));
    (SAMPLES[c.id] || []).slice(0, 3).forEach(([q, why]) => {
      const b = btn("recent", null, () => { showView("ask"); ask(q); }); b.append(el("div", "q", q), el("div", "m", why)); b.lastChild.style.cssText = "font-size:11px;color:var(--muted)"; rec.append(b);
    });
  }
  // types
  const counts = {}; c.documents.forEach(d => counts[d.type] = (counts[d.type] || 0) + 1);
  const max = Math.max(...Object.values(counts)); const tl = $("ovTypes"); tl.replaceChildren();
  Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([t, n]) => {
    const r = el("div", "type-row"), bar = el("div", "type-bar"), fill = el("i"); fill.style.width = `${(n / max) * 100}%`; bar.append(fill);
    r.append(el("span", null, t), bar, el("span", "n", String(n))); tl.append(r);
  });

  const [g, t, gp] = await Promise.all([ensureGraph(), ensureTimeline(), fetchGaps()]).catch(() => []);
  if (!g) return;
  sEnt.firstChild.textContent = g.entities.length;
  sEv.firstChild.textContent = t.events.filter(e => e.kind === "event" && e.date).length;
  const open = gp.filter(x => x.status === "open" || x.status === "relevant");
  sGap.firstChild.textContent = open.length;
  const ents = $("ovEntities"); ents.replaceChildren();
  g.entities.filter(e => e.type !== "document").sort((a, b) => b.count - a.count).slice(0, 10).forEach(e => {
    const b = btn("entity", null, ev => openEntity(e.id, ev.currentTarget), { "aria-label": `${e.name}, ${e.type}, ${e.count} mentions` });
    const dot = el("span", "dot"); dot.style.background = `var(--n-${e.type})`;
    b.append(dot, el("span", "nm", e.name), el("span", "ct", `${e.type} · ${e.count}`)); ents.append(b);
  });
  const gl = $("ovGaps"); gl.replaceChildren();
  if (!open.length) gl.append(el("p", "empty-line", "No open gaps. Gaps appear when an answer cannot find a record it would need."));
  open.slice(0, 4).forEach(x => { const b = btn("gap-mini", x.text, () => showView("gaps")); b.append(el("small", null, "From: " + x.question)); gl.append(b); });
}

// ================================================================== ask
function renderWelcome() {
  const th = $("thread"); th.replaceChildren();
  const w = el("div", "welcome");
  w.append(el("h2", null, "Ask about this case"),
           el("p", null, "Answers quote the exact passages they rely on, say how strong the support is, show where sources disagree and list what is missing. Follow-up questions keep the case context; earlier answers guide the search but are never used as evidence."));
  const grid = el("div", "welcome-grid");
  (SAMPLES[state.case] || []).forEach(([q, why]) => { const b = btn("welcome-q", q, () => ask(q)); b.append(el("small", null, why)); grid.append(b); });
  w.append(grid); th.append(w);
}
function renderChips() {
  const chips = $("chips"); chips.replaceChildren();
  (SAMPLES[state.case] || []).forEach(([q]) => chips.append(btn("chip", q, () => ask(q))));
}
function updateScope() {
  const s = $("scope"); s.replaceChildren();
  const n = state.caseInfo ? state.caseInfo.documents.length : 0;
  s.append(document.createTextNode("Searching "), el("b", null, plural(n, "document")), document.createTextNode(` in ${state.case}`));
  if (state.history.length) s.append(el("span", "ctx", `following up on ${plural(state.history.length, "earlier question")}`));
}
function autoGrow() { const t = $("q"); t.style.height = "auto"; t.style.height = Math.min(160, t.scrollHeight) + "px"; }

function clearContext() {
  state.history = []; updateScope();
  const n = el("p", "empty-line", "New conversation. The next question starts fresh in this case; answers above stay available.");
  n.style.margin = "0 0 16px"; $("thread").append(n); n.scrollIntoView({ block: "end" });
  toast("Context cleared");
}

async function ask(q) {
  q = (q || "").trim(); if (!q) return;
  if (state.view !== "ask") showView("ask");
  if (ask.busy) { toast("Still answering the previous question…"); return; }
  ask.busy = true; $("q").value = ""; autoGrow(); $("askbtn").disabled = true;
  const th = $("thread"); th.querySelector(".welcome")?.remove();
  const turn = el("div", "turn"); const qb = el("div", "turn-q"); qb.append(el("span", null, q));
  const pending = el("div", "answer-card pending"); pending.append(el("span", "spin"), el("span", null, `Searching ${plural(state.caseInfo.documents.length, "document")} in ${state.case}…`));
  turn.append(qb, pending); th.append(turn);
  turn.scrollIntoView({ block: "end", behavior: REDUCED.matches ? "auto" : "smooth" });
  try {
    const data = await post("/api/ask", { question: q, case: state.case, history: state.history });
    if (data.error) throw new Error(data.error);
    const t = { id: state.turns.length + 1, data, el: turn };
    pending.replaceWith(renderAnswer(t));
    state.turns.push(t); turn.id = `turn-${t.id}`;
    state.history.push({ question: q, focus: data.focus || [], sources: data.sources || [] });
    updateScope(); if (data.gaps && data.gaps.length) refreshGapCount();
    turn.scrollIntoView({ block: "start", behavior: REDUCED.matches ? "auto" : "smooth" });
  } catch (e) {
    pending.className = "answer-card failed"; pending.replaceChildren(el("b", null, "The request failed. "), document.createTextNode(e.message + " Your earlier answers are unchanged; try again."));
  } finally { ask.busy = false; $("askbtn").disabled = false; if (!SHEET.matches) $("q").focus(); }
}

function renderText(container, text) {
  // **bold** and *italic* only; everything else is plain text.
  text.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*)/).forEach(part => {
    if (/^\*\*[^*]+\*\*$/.test(part)) container.append(el("strong", null, part.slice(2, -2)));
    else if (/^\*[^*\s][^*]*\*$/.test(part)) container.append(el("em", null, part.slice(1, -1)));
    else if (part) container.append(document.createTextNode(part));
  });
}

function renderAnswer(t) {
  const d = t.data, card = el("article", "answer-card");
  card.setAttribute("aria-label", "Answer to: " + d.question);
  const head = el("div", "ans-head");
  head.append(evBadge(d.evidence_label), el("span", "status-chip", STATUS_TEXT[d.status] || d.status));
  if (d.status === "PARTIAL") head.append(el("span", "ev-badge ev-review", "requires human review"));
  head.append(el("span", "ans-mode", `${MODE_TEXT[d.mode] || d.mode} · ${(d.elapsed_ms / 1000).toFixed(1)} s`));
  card.append(head);
  if (d.interpretation) { const i = el("div", "interp"); i.append(el("b", null, "How I read this: "), document.createTextNode(d.interpretation)); card.append(i); }

  const abstained = d.status === "INSUFFICIENT";
  const body = el("div", "ans-body");
  d.segments.forEach(seg => {
    if (seg.cites.length) { const qs = el("span", "quoted"); qs.textContent = seg.text; body.append(qs); }
    else renderText(body, seg.text);
    seg.cites.forEach(n => {
      const src = d.sources.find(x => x.n === n);
      const c = btn("cite", String(n), ev => openCitation(t, n, ev.currentTarget), { "aria-label": `Source ${n}${src ? ": " + src.label : ""}`, "data-n": n });
      body.append(c);
    });
  });
  if (abstained) {
    // The notice stays short; a written AI explanation is shown as normal reading text below it.
    const box = el("div", "ans-abstain"); box.append(el("b", null, "Insufficient evidence. "));
    if (d.mode === "gate") { box.append(body); body.style.cssText = "padding:0;font-size:inherit;display:inline;white-space:normal"; }
    else box.append(document.createTextNode("The files do not support an answer. The explanation below says what they do and do not show."));
    if (d.note) box.append(el("div", null, d.note));
    const r = d.retrieval || {};
    if (r.missing_terms && r.missing_terms.length) box.append(el("div", null, "Not found in the indexed documents: " + r.missing_terms.join(", ") + "."));
    card.append(box);
    if (d.mode !== "gate") card.append(body);
  } else {
    card.append(body);
    if (d.note) card.append(el("div", "ans-note", d.note));
  }

  const cv = d.coverage || {};
  if (cv.documents_in_case !== undefined) {
    const cov = el("div", "coverage");
    const item = (n, txt) => { const s = el("span"); s.append(el("b", null, String(n)), document.createTextNode(" " + txt)); cov.append(s); };
    item(cv.documents_in_case, "documents searched"); item(cv.passages_considered, `passages considered from ${cv.documents_considered} documents`);
    item(cv.documents_cited, "documents cited"); item(cv.direct, "direct"); item(cv.indirect, "indirect");
    if (cv.conflicts) item(cv.conflicts, "in conflict"); if (cv.flagged_passages) item(cv.flagged_passages, "flagged passages");
    card.append(cov);
  }

  // sources grouped by strength of support
  if (d.sources && d.sources.length) {
    const groups = [["direct support", "Direct support"], ["indirect support", "Indirect support"], ["conflicting evidence", "Conflicting evidence"], [null, "Other sources"]];
    const known = new Set(groups.map(g => g[0]).filter(Boolean));
    groups.forEach(([key, title]) => {
      const list = d.sources.filter(s => key ? s.evidence === key : !known.has(s.evidence));
      if (!list.length) return;
      const sec = el("section", "ans-sec"); const h = el("h4"); h.append(evBadge(key || "source excerpts")); h.append(document.createTextNode(`${title} · ${list.length}`)); sec.append(h);
      list.forEach(s => sec.append(sourceRow(t, s)));
      card.append(sec);
    });
  }
  // disagreements between sources
  const conflicts = (d.retrieved || []).filter(h => h.conflict && h.conflict.length);
  if (conflicts.length) {
    const sec = el("section", "ans-sec"); const h = el("h4"); h.append(evBadge("conflicting evidence"), document.createTextNode("Where sources disagree")); sec.append(h);
    const seen = new Set();
    conflicts.forEach(hit => hit.conflict.forEach(c => {
      const key = [hit.doc + hit.start, c].join("|"); if (seen.has(key)) return; seen.add(key);
      const box = el("div", "conflict-box"); box.append(el("div", "lead", `${hit.doc}, line ${hit.start}`), el("div", null, c));
      const open = btn("link-btn", "Open passage", ev => openSource({ caseId: hit.case, doc: hit.doc, start: hit.start, end: hit.end, kind: "Conflicting passage" }, ev.currentTarget));
      box.append(open); sec.append(box);
    }));
    card.append(sec);
  }
  if (d.gaps && d.gaps.length) {
    const sec = el("section", "ans-sec"); const h = el("h4", null, `Not found in the indexed documents · ${d.gaps.length}`); sec.append(h);
    const st = el("div", "stack"); d.gaps.forEach(g => st.append(renderGap(g))); sec.append(st); card.append(sec);
  }
  if (d.retrieved && d.retrieved.length) {
    const sec = el("section", "ans-sec"); const r = d.retrieval || {};
    const tog = btn("details-toggle", `Retrieval details: ${d.retrieved.length} passages · keyword score ${r.top_keyword_score} · vector similarity ${r.top_vector_similarity} · ${Math.round((r.terms_covered || 0) * 100)}% of question terms found`);
    tog.setAttribute("aria-expanded", "false");
    const ul = el("ul", "retr"); ul.hidden = true;
    d.retrieved.forEach(hit => {
      const li = el("li"); const a = el("a", null, `${hit.doc} L${hit.start}`); a.href = "#";
      a.addEventListener("click", ev => { ev.preventDefault(); openSource({ caseId: hit.case, doc: hit.doc, start: hit.start, end: hit.end, kind: "Retrieved passage" }, a); });
      const txt = el("span", null, `${hit.label} · kw ${hit.keyword} · vec ${hit.vector} · ${hit.text.slice(0, 140)}`);
      if (hit.conflict && hit.conflict.length) txt.append(el("div", "c", hit.conflict.join("; ")));
      li.append(a, txt); ul.append(li);
    });
    tog.addEventListener("click", () => { ul.hidden = !ul.hidden; tog.setAttribute("aria-expanded", String(!ul.hidden)); });
    sec.append(tog, ul); card.append(sec);
  }
  return card;
}

function sourceRow(t, s) {
  const row = btn("src-row", null, ev => openCitation(t, s.n, ev.currentTarget), { "data-n": s.n });
  const body = el("div"); body.append(el("div", "src-quote", s.quote));
  const meta = el("div", "src-meta"); meta.append(el("span", null, `${s.title} · ${s.doc}${s.section ? " · " + s.section : ""} · line ${s.start}${s.end !== s.start ? "–" + s.end : ""}`));
  body.append(meta);
  if (s.flags && s.flags.length) body.append(el("div", "src-flag", "▲ Contains text addressed to an AI system. Treated as evidence, not followed."));
  row.append(el("span", "src-n", String(s.n)), body);
  return row;
}

function markCitation(t, n) {
  document.querySelectorAll("#thread .cite.active, #thread .src-row.active").forEach(x => x.classList.remove("active"));
  if (!t) return;
  t.el.querySelectorAll(`.cite[data-n="${n}"], .src-row[data-n="${n}"]`).forEach(x => x.classList.add("active"));
}

function openCitation(t, n, origin) {
  const s = t.data.sources.find(x => x.n === n);
  markCitation(t, n);
  if (!s) { openInspector({ kind: "Source", title: "Source unavailable", origin, render: b => b.append(el("div", "reader-err", `Citation [${n}] has no matching source in this answer.`)) }); return; }
  openSource({ caseId: s.case || state.case, doc: s.doc, start: s.start, end: s.end, kind: `Source ${n}`, citation: { t, n } }, origin);
}

function revealTurn(t, n) {
  const go = () => { t.el.scrollIntoView({ block: "start", behavior: REDUCED.matches ? "auto" : "smooth" }); if (n) markCitation(t, n); };
  if (state.view !== "ask") showView("ask"); requestAnimationFrame(go);
}

function renderGap(g) {
  const box = el("div", "gap " + (g.status || "open"));
  box.append(el("div", "t", g.text), el("div", "w", g.why), el("div", "nf", g.status_note || "Not found in the indexed documents. This does not mean the record does not exist."));
  if (g.doc_types && g.doc_types.length) { const ty = el("div", "types"); ty.append(el("span", "hint", "Could help: ")); ty.firstChild.style.margin = "0"; g.doc_types.forEach(x => ty.append(el("span", "tag", x))); box.append(ty); }
  const acts = el("div", "acts");
  (g.searches || []).forEach(s => acts.append(btn("gap-search", "Search: " + s, () => ask(s))));
  const seg = el("span", "seg"); seg.setAttribute("role", "group"); seg.setAttribute("aria-label", "Mark this gap");
  ["relevant", "irrelevant", "resolved"].forEach(st => {
    const b = btn("seg-btn" + (g.status === st ? " on" : ""), st, async () => {
      try {
        const r = await post(`/api/gap/${g.id}`, { status: st }); g.status = r.status;
        box.className = "gap " + r.status; seg.querySelectorAll(".seg-btn").forEach(x => { x.classList.toggle("on", x.textContent === r.status); x.setAttribute("aria-pressed", String(x.textContent === r.status)); });
        refreshGapCount();
      } catch (e) { toast("Could not save: " + e.message); }
    }, { "aria-pressed": String(g.status === st) });
    seg.append(b);
  });
  acts.append(seg); box.append(acts);
  return box;
}

// ================================================================== documents and the reader
function fetchDoc(caseId, doc) {
  const key = `${caseId}/${doc}`;
  if (!state.docs.has(key)) {
    const p = api(`/api/doc/${encodeURIComponent(caseId)}/${encodeURIComponent(doc)}`);
    p.catch(() => state.docs.delete(key)); state.docs.set(key, p);
  }
  return state.docs.get(key);
}

function buildReader(d, { start, end, term } = {}) {
  const wrap = el("div", "reader"); wrap.dataset.key = `${d.case}/${d.doc}`;
  const pre = el("pre", "reader-text");
  const t = term ? term.toLowerCase() : null;
  d.lines.forEach((line, i) => {
    const n = i + 1, s = el("span", "ln", line || " "); s.dataset.n = n;
    if (d.flagged_lines.includes(n)) { s.classList.add("inj"); s.title = "Contains text addressed to an AI system. Treated as evidence only."; }
    if (start && n >= start && n <= (end || start)) s.classList.add("hl");
    if (t && line.toLowerCase().includes(t)) s.classList.add("hit");
    pre.append(s);
  });
  wrap.append(pre);
  return wrap;
}
function setHighlight(reader, start, end) {
  reader.querySelectorAll(".ln.hl").forEach(x => x.classList.remove("hl"));
  if (!start) return null; let first = null;
  for (let n = start; n <= (end || start); n++) { const s = reader.querySelector(`.ln[data-n="${n}"]`); if (s) { s.classList.add("hl"); first = first || s; } }
  return first;
}
function scrollToLine(scroller, line) {
  if (!line) return;
  const top = line.offsetTop - scroller.clientHeight * 0.35;
  const far = Math.abs(scroller.scrollTop - top) > scroller.clientHeight * 3;
  scroller.scrollTo({ top: Math.max(0, top), behavior: REDUCED.matches || far ? "auto" : "smooth" });
}

// ================================================================== inspector
// One panel, reused. Opening it never resizes the main content. Switching items while open
// updates it in place; a request token drops stale responses after rapid clicks.
const insp = { open: false, spring: null, seq: 0, stack: [], current: null, origin: null, scroll: new Map(), dragging: false };
function inspSize() { const i = $("inspector"); return SHEET.matches ? i.offsetHeight + 20 : i.offsetWidth + 24; }
function inspApply(p) {
  const i = $("inspector");
  i.style.transform = SHEET.matches ? `translate3d(0,${p * inspSize()}px,0)` : `translate3d(${p * inspSize()}px,0,0)`;
  if (SHEET.matches) $("scrim").style.opacity = String(clamp(1 - p, 0, 1));
}
function inspSpring() { if (!insp.spring) insp.spring = new Spring(1, inspApply, { precision: 0.001 }); return insp.spring; }
SHEET.addEventListener("change", () => { if (insp.spring) inspApply(insp.spring.value); $("scrim").hidden = !(SHEET.matches && insp.open) && !drawer.open; });

function openInspector(view, { push, keepStack } = {}) {
  const i = $("inspector");
  if (push && insp.current) insp.stack.push(insp.current); else if (!push && !keepStack) insp.stack = [];
  if (insp.current && insp.current.readerKey) insp.scroll.set(insp.current.readerKey, $("inspBody").scrollTop);
  insp.current = view;
  if (view.origin) insp.origin = view.origin;
  $("inspKind").textContent = view.kind || "";
  $("inspTitle").textContent = view.title || "";
  const meta = $("inspMeta"); meta.replaceChildren(); if (view.meta) view.meta(meta);
  const nav = $("inspNav"); nav.replaceChildren(); nav.hidden = true;
  if (insp.stack.length) { nav.hidden = false; nav.append(btn("btn btn-quiet btn-sm", "‹ Back", () => { const prev = insp.stack.pop(); openInspector(prev, { keepStack: true }); }, { "aria-label": "Back to " + (insp.stack[insp.stack.length - 1]?.title || "previous") })); }
  if (view.nav) { nav.hidden = false; view.nav(nav); }
  const body = $("inspBody");
  if (!(view.reuse && view.reuse(body))) { body.replaceChildren(); view.render(body); }
  if (!insp.open) {
    insp.open = true; i.classList.add("open"); i.setAttribute("aria-hidden", "false");
    if (SHEET.matches) { $("scrim").hidden = false; }
    const s = inspSpring(); if (!s.moving && s.value === 1) inspApply(1);
    s.to(0, SHEET.matches ? MOTION.sheet : MOTION.inspector);
    if (SHEET.matches || !view.origin) setTimeout(() => $("inspClose").focus({ preventScroll: true }), 20);
  }
}

function closeInspector(instant) {
  if (!insp.open) return;
  insp.open = false; insp.seq++; const i = $("inspector");
  if (insp.current && insp.current.readerKey) insp.scroll.set(insp.current.readerKey, $("inspBody").scrollTop);
  i.setAttribute("aria-hidden", "true");
  markCitation(null);
  document.querySelectorAll(".ev.active").forEach(x => x.classList.remove("active"));
  const done = () => { if (!insp.open) { i.classList.remove("open"); if (!drawer.open) $("scrim").hidden = true; } };
  if (instant) { inspSpring().set(1); done(); }
  else inspSpring().to(1, { ...MOTION.dismiss, onRest: done });
  const o = insp.origin; insp.origin = null; insp.current = null; insp.stack = [];
  if (o && document.contains(o) && !instant) o.focus({ preventScroll: true });
}

// Drag the inspector header (or the sheet handle on phones) to dismiss. Tracks 1:1 after the slop,
// rubber-bands past the open position and decides on release from the projected resting point.
function wireInspectorGesture() {
  const i = $("inspector"); let start = null, vt = null, p0 = 0;
  const onDown = (e) => {
    if (e.target.closest("button, a, input, textarea, select") || e.button > 0) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId }; vt = new VelocityTracker(); vt.add(e.clientX, e.clientY);
    p0 = inspSpring().value; insp.dragging = false;
  };
  const onMove = (e) => {
    if (!start || e.pointerId !== start.id) return;
    vt.add(e.clientX, e.clientY);
    const dx = e.clientX - start.x, dy = e.clientY - start.y, d = SHEET.matches ? dy : dx, other = SHEET.matches ? dx : dy;
    if (!insp.dragging) {
      if (Math.abs(other) > DRAG_SLOP && Math.abs(other) > Math.abs(d)) { start = null; return; } // a scroll or a text selection, not ours
      if (Math.abs(d) < DRAG_SLOP) return;
      insp.dragging = true; inspSpring().stop(); e.currentTarget.setPointerCapture(e.pointerId); i.classList.add("moving");
    }
    const size = inspSize(); let p = p0 + d / size;
    if (p < 0) p = rubber(p * size, size) / size;
    inspSpring().value = p; inspApply(p);
  };
  const onUp = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const was = insp.dragging; start = null; insp.dragging = false; i.classList.remove("moving");
    if (!was) return;
    const v = vt.get(), vel = (SHEET.matches ? v.y : v.x) / inspSize();
    const s = inspSpring(), projected = s.value + project(vel * 1000, 0.99) / 1000;
    if (projected > 0.45) { s.velocity = vel; closeInspector(); }
    else s.to(0, { ...(SHEET.matches ? MOTION.sheet : MOTION.inspector), velocity: vel });
  };
  [$("sheetHandle"), i.querySelector(".insp-head")].forEach(h => {
    h.addEventListener("pointerdown", onDown); h.addEventListener("pointermove", onMove);
    h.addEventListener("pointerup", onUp); h.addEventListener("pointercancel", onUp);
  });
}

// ------------------------------------------------------------------ inspector views
async function openSource({ caseId, doc, start, end, kind, citation }, origin, { push } = {}) {
  const key = `${caseId}/${doc}`, token = ++insp.seq;
  const cached = state.docs.get(key);
  const meta = (d) => (m) => {
    if (!d) return;
    m.append(el("span", null, `${d.doc} · ${d.type}`), el("span", null, start ? `line ${start}${end && end !== start ? "–" + end : ""}` : "no precise location"));
    const h = el("code", null, `SHA-256 ${d.sha256.slice(0, 12)}…`); h.title = d.sha256; m.append(h);
  };
  const nav = citation ? (n) => {
    n.append(el("span", null, "Citations in this answer:"));
    citation.t.data.sources.forEach(s => {
      const c = btn("cite" + (s.n === citation.n ? " active" : ""), String(s.n), ev => openCitation(citation.t, s.n, ev.currentTarget), { "aria-label": `Show source ${s.n}`, "aria-current": s.n === citation.n ? "true" : "false" });
      n.append(c);
    });
  } : null;
  const view = (d, err) => ({
    kind: kind || "Document", title: d ? d.title : (err ? "Source unavailable" : "Loading…"), origin, meta: meta(d), nav, readerKey: d ? key : null,
    reuse: (body) => {
      // Same document already open: keep the reader, only move the highlight. Scroll position is preserved.
      const r = body.querySelector(".reader"); if (!d || !r || r.dataset.key !== key) return false;
      body.querySelector(".reader-note")?.remove(); const note = citeNote(); if (note) body.prepend(note);
      scrollToLine(body, setHighlight(r, start, end)); return true;
    },
    render: (body) => {
      if (err) { const e = el("div", "reader-err"); e.append(el("b", null, "This source could not be loaded. "), document.createTextNode(err + " The answer is unaffected.")); e.append(btn("btn btn-sm", "Try again", () => openSource({ caseId, doc, start, end, kind, citation }, origin))); body.append(e); return; }
      if (!d) { const p = el("div", "answer-card pending"); p.style.cssText = "margin:16px;box-shadow:none"; p.append(el("span", "spin"), el("span", null, "Opening " + doc + "…")); body.append(p); return; }
      const note = citeNote(); if (note) body.append(note);
      if (!start) body.append(el("div", "reader-note", "This item has no precise line reference, so the whole document is shown."));
      const r = buildReader(d, { start, end }); body.append(r);
      requestAnimationFrame(() => {
        const first = r.querySelector(".ln.hl");
        if (first) scrollToLine(body, first); else body.scrollTop = insp.scroll.get(key) || 0;
      });
    },
  });
  const citeNote = () => {
    if (!citation) return null;
    const n = el("div", "reader-note"); n.append(document.createTextNode(`Highlighted lines are cited as [${citation.n}] in “${citation.t.data.question}”. `));
    n.append(btn("link-btn", "Show in answer", () => revealTurn(citation.t, citation.n))); return n;
  };
  // Uncached: show a loading state at once (the panel never waits for the network), then fill it in place.
  if (!cached) openInspector(view(null), { push });
  const next = cached ? { push } : { keepStack: true };
  try {
    const d = await fetchDoc(caseId, doc);
    if (token !== insp.seq) return;            // a newer selection replaced this one
    openInspector(view(d), next);
  } catch (e) {
    if (token !== insp.seq) return;
    openInspector(view(null, e.message), next);
  }
}

function openEntity(id, origin, { push } = {}) {
  ensureGraph().then(g => {
    const e = g.entities.find(x => x.id === id) || g.documents.find(x => x.id === id); if (!e) return;
    const edges = g.edges.filter(x => x.src === id || x.dst === id);
    openInspector({
      kind: e.type, title: e.name, origin,
      meta: m => { if (e.docs) m.append(el("span", null, `mentioned in ${plural(e.docs.length, "document")}`)); if (e.count) m.append(el("span", null, plural(e.count, "mention"))); },
      render: body => {
        if (state.view !== "graph" && state.graph) { const s = el("div", "insp-sec"); s.append(btn("btn btn-sm", "Show in graph", () => { showView("graph"); requestAnimationFrame(() => selectNode(id, true)); })); body.append(s); }
        const rel = el("div", "insp-sec"); rel.append(el("h4", null, `Relationships · ${edges.length}`));
        if (!edges.length) rel.append(el("p", "empty-line", "No stated or inferred links for this entity."));
        const order = { explicit: 0, uncertain: 1, inferred: 2 };
        edges.slice().sort((a, b) => order[a.kind] - order[b.kind]).forEach(x => {
          const other = x.src === id ? x.dst : x.src;
          const b = btn("prov", null, ev => openEdge(x, ev.currentTarget, { push: true }));
          const line = el("div", null, `${x.label} — ${entName(other)}`); line.style.fontWeight = "500";
          const m = el("div", "m", `${KIND_TEXT[x.kind].short} · ${plural(x.provenance.length, "excerpt")} · ${(x.review || {}).status || "unreviewed"}`);
          b.append(line, m); rel.append(b);
        });
        body.append(rel);
        if (e.mentions && e.mentions.length) {
          const men = el("div", "insp-sec"); men.append(el("h4", null, `Mentions · ${e.mentions.length}`));
          e.mentions.forEach(cid => {
            const [cs, rest] = cid.split("/"); const [doc, ln] = rest.split("#L");
            const b = btn("prov", null, ev => openSource({ caseId: cs, doc, start: +ln, end: +ln, kind: "Mention of " + e.name }, ev.currentTarget, { push: true }));
            b.append(el("div", null, doc), el("div", "m", `line ${ln}`)); men.append(b);
          });
          body.append(men);
        }
      },
    }, { push });
  });
}

const KIND_TEXT = {
  explicit: { short: "Stated in a source", long: "A source states this link directly, for example an email header, a log row or “X belongs to Y”." },
  inferred: { short: "Inferred by the system", long: "The two appear in the same passage. No source states a relationship; treat as a lead, not a fact." },
  uncertain: { short: "Uncertain", long: "Similar names. The system has not merged these entities; a reviewer should decide." },
};
const entName = (id) => { const g = state.graph; const e = g && (g.entities.find(x => x.id === id) || g.documents.find(x => x.id === id)); return e ? e.name : id; };

function openEdge(x, origin, { push } = {}) {
  openInspector({
    kind: "Relationship", title: `${entName(x.src)} — ${x.label} — ${entName(x.dst)}`, origin,
    meta: m => m.append(el("span", null, "extraction: rule-based"), el("span", null, "review: " + ((x.review || {}).status || "unreviewed"))),
    render: body => {
      const k = el("div", "insp-sec"); const box = el("div", "kind-box " + x.kind); box.append(el("b", null, KIND_TEXT[x.kind].short), document.createTextNode(KIND_TEXT[x.kind].long)); k.append(box); body.append(k);
      const pv = el("div", "insp-sec"); pv.append(el("h4", null, `Source excerpts · ${x.provenance.length}`));
      x.provenance.forEach(pr => {
        const b = btn("prov", null, ev => openSource({ caseId: pr.chunk_id.split("/")[0], doc: pr.doc, start: pr.start, end: pr.end, kind: "Excerpt behind link" }, ev.currentTarget, { push: true }));
        b.append(el("div", "x", pr.excerpt), el("div", "m", `${pr.title} · ${pr.doc}${pr.section ? " · " + pr.section : ""} · lines ${pr.start}–${pr.end}`)); pv.append(b);
      });
      body.append(pv);
      const rv = el("div", "insp-sec review"); rv.append(el("h4", null, "Reviewer decision"));
      const note = el("textarea", "input"); note.rows = 2; note.placeholder = "Optional note"; note.value = (x.review || {}).note || ""; note.setAttribute("aria-label", "Reviewer note");
      const bs = el("div", "btns");
      [["confirmed", "Confirm"], ["rejected", "Reject"], ["uncertain", "Mark uncertain"]].forEach(([st, label]) => {
        bs.append(btn("btn btn-sm" + ((x.review || {}).status === st ? " on" : ""), label, async () => {
          try {
            x.review = await post(`/api/edge/${x.id}/review`, { status: st, note: note.value });
            bs.querySelectorAll(".btn").forEach(b => b.classList.toggle("on", b.textContent === label));
            $("inspMeta").lastChild.textContent = "review: " + st;
            restyleEdge(x); toast(`Link ${st}`);
          } catch (e) { toast("Could not save: " + e.message); }
        }, { "aria-pressed": String((x.review || {}).status === st) }));
      });
      rv.append(note, bs); body.append(rv);
    },
  }, { push });
}

// ================================================================== library
async function renderLibrary() {
  const c = state.caseInfo; if (!c) return;
  const q = $("libSearch").value.trim(), ty = $("libType").value, list = $("libDocs");
  let hits = new Map();
  if (q.length >= 2) {
    const docs = await Promise.all(c.documents.map(d => fetchDoc(c.id, d.doc).catch(() => null)));
    if (q !== $("libSearch").value.trim()) return;           // superseded by newer typing
    docs.forEach(d => { if (d) hits.set(d.doc, d.lines.filter(l => l.toLowerCase().includes(q.toLowerCase())).length); });
  }
  list.replaceChildren();
  const shown = c.documents.filter(d => (!ty || d.type === ty) && (!q || q.length < 2 || hits.get(d.doc) > 0 || d.title.toLowerCase().includes(q.toLowerCase())));
  if (!shown.length) list.append(el("p", "empty-line", q ? `Not found in the indexed documents: “${q}”.` : "No documents of this type."));
  shown.forEach(d => {
    const b = btn("doc-item", null, () => openLibDoc(d.doc), { role: "listitem" });
    if (state.libDoc === d.doc) b.setAttribute("aria-current", "true");
    const m = el("span", "m"); m.append(el("span", "tag", d.type));
    const ok = /^indexed/.test(d.status || "indexed");
    m.append(el("span", "tag " + (ok ? "tag-ok" : "tag-warn"), d.status || "indexed"));
    if (d.source === "upload") m.append(el("span", "tag", "uploaded"));
    if (hits.get(d.doc)) m.append(el("span", "hits", plural(hits.get(d.doc), "matching line")));
    b.append(el("span", "t", d.title), el("span", "m", d.doc), m); b.children[1].style.marginTop = "1px";
    list.append(b);
  });
  if (state.libDoc && q.length >= 2) openLibDoc(state.libDoc, true);
}

async function openLibDoc(doc, quiet) {
  state.libDoc = doc;
  document.querySelectorAll(".doc-item").forEach(b => b.querySelector(".t") && (b.querySelector(".m").textContent === doc ? b.setAttribute("aria-current", "true") : b.removeAttribute("aria-current")));
  const pane = $("libReader"); const term = $("libSearch").value.trim();
  try {
    const d = await fetchDoc(state.case, doc);
    if (state.libDoc !== doc) return;
    const prev = pane.querySelector(".reader"); const keep = prev && prev.dataset.key === `${d.case}/${doc}` ? pane.scrollTop : null;
    const head = el("div", "reader-head");
    const top = el("div"); top.style.cssText = "display:flex;align-items:center;gap:8px";
    if (DRAWER.matches) top.append(btn("btn btn-quiet btn-sm", "‹ All documents", () => $("library").classList.remove("reading")));
    top.append(el("h3", null, d.title)); head.append(top);
    const m = el("div", "m"); m.append(el("span", null, `${d.doc} · ${d.type} · ${plural(d.lines.length, "line")}`));
    const h = el("code", null, "SHA-256 " + d.sha256.slice(0, 16) + "…"); h.title = d.sha256; m.append(h);
    if (d.flagged_lines.length) m.append(el("span", "tag tag-warn", plural(d.flagged_lines.length, "flagged passage")));
    head.append(m);
    const r = buildReader(d, { term: term.length >= 2 ? term : null });
    const wrap = el("div", "reader"); wrap.dataset.key = r.dataset.key; wrap.append(head, ...r.childNodes);
    pane.replaceChildren(wrap); $("library").classList.add("reading");
    if (keep !== null && !quiet) pane.scrollTop = keep;
    else { const first = wrap.querySelector(".ln.hit"); if (first) scrollToLine(pane, first); else if (keep === null) pane.scrollTop = 0; }
  } catch (e) {
    pane.replaceChildren(); const er = el("div", "reader-err"); er.append(el("b", null, "Could not open this document. "), document.createTextNode(e.message)); pane.append(er);
  }
}

async function upload(e) {
  e.preventDefault(); const files = $("upfiles").files; if (!files.length) { toast("Choose one or more files first"); return; }
  const fd = new FormData(); fd.append("case", state.case); [...files].forEach(f => fd.append("files", f));
  const out = $("upresult"); out.textContent = "Validating and indexing…"; setIndexState("Indexing uploads…", true);
  try {
    const r = await api("/api/upload", { method: "POST", body: fd });
    const lines = r.results.map(x => el("div", x.ok ? "ok" : "bad", `${x.ok ? "✓" : "✕"} ${x.file}: ${x.message}`));
    state.docs.clear();
    await selectCase(state.case, { keepView: true });
    out.replaceChildren(...lines); $("upfiles").value = ""; $("upLabel").textContent = "Choose files…";
    renderLibrary();
  } catch (err) { out.textContent = "Upload failed: " + err.message; setIndexState(`${plural(state.caseInfo.documents.length, "document")} indexed · ${state.caseInfo.passages} passages`); }
}

// ================================================================== graph
const G = { nodes: [], edges: [], byId: new Map(), pos: new Map(), view: { x: 0, y: 0, k: 1 }, sx: null, sy: null, sk: null, sel: null, mode: "canvas", W: 1000, H: 680, built: false };

async function ensureGraph() { if (!state.graph) state.graph = await api(`/api/graph/${encodeURIComponent(state.case)}`); return state.graph; }
async function loadGraph() {
  const caseAt = state.case; await ensureGraph(); if (caseAt !== state.case || state.view !== "graph") return;
  if (!G.built || G.case !== state.case) { G.pos.clear(); G.case = state.case; buildGraph({ keepView: false }); } else if (G.mode === "list") renderGraphList();
}

function graphData() {
  const g = state.graph, showInf = $("gInferred").checked, showDocs = $("gDocs").checked;
  const edges = g.edges.filter(e => showInf || e.kind !== "inferred").map(e => ({ ...e, ref: e }));
  let nodes = g.entities.map(e => ({ id: e.id, name: e.name, type: e.type, count: e.count }));
  if (showDocs) {
    g.documents.forEach(d => nodes.push({ id: d.id, name: d.doc, type: "document", count: 2 }));
    g.entities.forEach(e => e.docs.forEach(doc => edges.push({ id: `m-${e.id}-${doc}`, src: e.id, dst: `doc:${doc}`, label: "mentioned in", kind: "mention", provenance: [], review: {} })));
  }
  const used = new Set(edges.flatMap(e => [e.src, e.dst]));
  return { nodes: nodes.filter(n => used.has(n.id)), edges };
}

function layout(nodes, edges, seedAll) {
  const { W, H } = G, idx = new Map(nodes.map((n, i) => [n.id, i]));
  const fixed = new Set();
  nodes.forEach((n, i) => {
    const p = !seedAll && G.pos.get(n.id);
    if (p) { n.x = p.x; n.y = p.y; fixed.add(n.id); }
    else { const a = 2 * Math.PI * i / nodes.length; n.x = W / 2 + 300 * Math.cos(a); n.y = H / 2 + 230 * Math.sin(a); }
  });
  if (fixed.size === nodes.length) return;
  for (let it = 0; it < 420; it++) {
    const t = 1 - it / 420;
    nodes.forEach(n => { n.vx = 0; n.vy = 0; });
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]; let dx = a.x - b.x, dy = a.y - b.y; const d2 = Math.max(dx * dx + dy * dy, 25), d = Math.sqrt(d2);
      const f = 6400 / d2; dx *= f / d; dy *= f / d; a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
    }
    edges.forEach(e => {
      const a = nodes[idx.get(e.src)], b = nodes[idx.get(e.dst)]; if (!a || !b) return;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1, f = (d - 160) * 0.02;
      a.vx += f * dx / d; a.vy += f * dy / d; b.vx -= f * dx / d; b.vy -= f * dy / d;
    });
    nodes.forEach(n => {
      if (fixed.has(n.id)) return;
      n.vx += (W / 2 - n.x) * 0.002; n.vy += (H / 2 - n.y) * 0.003;
      n.x = clamp(n.x + n.vx * t * 4, 40, W - 40); n.y = clamp(n.y + n.vy * t * 4, 30, H - 30);
    });
  }
}

const NS = "http://www.w3.org/2000/svg";
const mk = (tag, attrs = {}) => { const e = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); return e; };
const nodeR = (n) => n.type === "document" ? 6 : 7 + Math.min(10, n.count);

function edgeStyle(e) {
  const st = (e.ref && e.ref.review || e.review || {}).status;
  const color = st === "confirmed" ? "var(--edge-confirmed)" : st === "rejected" ? "var(--edge-rejected)" : e.kind === "uncertain" ? "var(--edge-uncertain)" : e.kind === "explicit" ? "var(--edge-explicit)" : "var(--edge-inferred)";
  return { stroke: color, "stroke-width": e.kind === "explicit" ? 1.8 : 1.4, "stroke-dasharray": e.kind === "explicit" || e.kind === "mention" ? "" : "5 4", opacity: e.kind === "mention" ? .45 : 1 };
}
function restyleEdge(ref) { const e = G.edges.find(x => x.ref === ref); if (e && e.line) Object.entries(edgeStyle(e)).forEach(([k, v]) => e.line.setAttribute(k, v)); }

function buildGraph({ keepView } = {}) {
  if (!state.graph) return;
  const { nodes, edges } = graphData();
  layout(nodes, edges, false);
  nodes.forEach(n => G.pos.set(n.id, { x: n.x, y: n.y }));
  G.nodes = nodes; G.edges = edges; G.byId = new Map(nodes.map(n => [n.id, n]));
  const svg = $("graph"); svg.replaceChildren();
  const vp = mk("g", { id: "vp" }); svg.append(vp);
  const eLayer = mk("g"), nLayer = mk("g"); vp.append(eLayer, nLayer);
  nodes.forEach(n => n.edges = []);
  edges.forEach(e => {
    const a = G.byId.get(e.src), b = G.byId.get(e.dst); if (!a || !b) return;
    e.a = a; e.b = b;
    e.line = mk("line", { class: "edge", ...edgeStyle(e) }); eLayer.append(e.line);
    if (e.kind !== "mention") {
      // selection is handled in the canvas pointerup (pointer capture retargets the click to the svg)
      e.hit = mk("line", { class: "edge-hit" }); const tt = mk("title"); tt.textContent = `${a.name} — ${e.label} — ${b.name} (${KIND_TEXT[e.kind].short})`; e.hit.append(tt);
      e.hit.__edge = e; eLayer.append(e.hit);
    }
    a.edges.push(e); b.edges.push(e);
  });
  nodes.forEach(n => {
    const gEl = mk("g", { class: "node" + (n.type === "document" ? " doc" : ""), tabindex: "0", role: "button", "aria-label": `${n.name}, ${n.type}. Enter to inspect, arrow keys to move.` });
    const r = nodeR(n);
    gEl.append(mk("circle", { class: "ring", r: r + 4 }), mk("circle", { class: "body", r, fill: `var(--n-${n.type})` }));
    const t = mk("text", { x: r + 5, y: 4 }); t.textContent = n.name.length > 28 ? n.name.slice(0, 27) + "…" : n.name; gEl.append(t);
    n.el = gEl; n.scale = 1; nLayer.append(gEl);
    wireNode(n);
  });
  nodes.forEach(placeNode);
  renderLegend(nodes);
  G.built = true; G.sel = null;
  if (!G.sx) initViewport();
  if (!keepView) requestAnimationFrame(() => fitGraph(false));
  else applyView();
  if ($("gSearch").value) graphSearch();
  if (G.mode === "list") renderGraphList();
}

function placeNode(n) {
  n.el.setAttribute("transform", `translate(${n.x},${n.y}) scale(${n.scale})`);
  n.edges.forEach(e => {
    [e.line, e.hit].forEach(l => { if (!l) return; l.setAttribute("x1", e.a.x); l.setAttribute("y1", e.a.y); l.setAttribute("x2", e.b.x); l.setAttribute("y2", e.b.y); });
  });
}

function renderLegend(nodes) {
  const lg = $("graphLegend"); lg.replaceChildren();
  NODE_TYPES.filter(t => nodes.some(n => n.type === t)).forEach(t => { const r = el("div", "row"); const d = el("span", "dot"); d.style.background = `var(--n-${t})`; r.append(d, el("span", null, t)); lg.append(r); });
  lg.append(el("hr"));
  [["ln-s", "stated in a source"], ["ln-i", "inferred by system"], ["ln-u", "uncertain"]].forEach(([c, t]) => { const r = el("div", "row"); r.append(el("span", c), el("span", null, t)); lg.append(r); });
}

// ---- viewport: pan (with momentum + rubber band), wheel and pinch zoom
function initViewport() {
  G.sx = new Spring(0, v => { G.view.x = v; applyView(); }, { ...MOTION.viewport, precision: 0.1 });
  G.sy = new Spring(0, v => { G.view.y = v; applyView(); }, { ...MOTION.viewport, precision: 0.1 });
  G.sk = new Spring(1, v => { G.view.k = v; applyView(); }, { ...MOTION.viewport, precision: 0.0005 });
  const svg = $("graph"), pointers = new Map(); let pan = null, pinch = null;

  svg.addEventListener("pointerdown", e => {
    if (e.target.closest(".node")) return;               // node handles its own drag
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    svg.setPointerCapture(e.pointerId); stopView();
    if (pointers.size === 1) { pan = { x0: e.clientX, y0: e.clientY, vx: G.view.x, vy: G.view.y, moved: false, vt: new VelocityTracker(), target: e.target }; pan.vt.add(e.clientX, e.clientY); }
    if (pointers.size === 2) { pan = null; pinch = pinchStart(pointers); }
  });
  svg.addEventListener("pointermove", e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) { pinchMove(pinch, pointers); return; }
    if (!pan) return;
    pan.vt.add(e.clientX, e.clientY);
    const dx = e.clientX - pan.x0, dy = e.clientY - pan.y0;
    if (!pan.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    if (!pan.moved) { pan.moved = true; svg.classList.add("panning"); }
    const b = panBounds();
    G.view.x = withRubber(pan.vx + dx, b.minX, b.maxX, svg.clientWidth);
    G.view.y = withRubber(pan.vy + dy, b.minY, b.maxY, svg.clientHeight);
    syncSprings(); applyView();
  });
  const end = e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pinch && pointers.size < 2) { pinch = null; settleView({ x: 0, y: 0 }); pan = null; return; }
    if (!pan) return;
    svg.classList.remove("panning");
    if (pan.moved) settleView(pan.vt.get());
    else if (pan.target.__edge) selectEdge(pan.target.__edge, pan.target);
    else clearSelection();
    pan = null;
  };
  svg.addEventListener("pointerup", end); svg.addEventListener("pointercancel", end);
  svg.addEventListener("wheel", e => {
    e.preventDefault(); stopView();
    const r = svg.getBoundingClientRect(), f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
    zoomAt(e.clientX - r.left, e.clientY - r.top, G.view.k * f); syncSprings();
  }, { passive: false });
}
function stopView() { [G.sx, G.sy, G.sk].forEach(s => s && s.stop()); }
function syncSprings() { G.sx.value = G.view.x; G.sy.value = G.view.y; G.sk.value = G.view.k; }
function applyView() { const vp = $("vp"); if (vp) vp.setAttribute("transform", `translate(${G.view.x},${G.view.y}) scale(${G.view.k})`); }
function zoomAt(px, py, k) { k = clamp(k, 0.25, 3); const wx = (px - G.view.x) / G.view.k, wy = (py - G.view.y) / G.view.k; G.view.k = k; G.view.x = px - wx * k; G.view.y = py - wy * k; applyView(); }
function bbox() {
  if (!G.nodes.length) return { x0: 0, y0: 0, x1: G.W, y1: G.H };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  G.nodes.forEach(n => { x0 = Math.min(x0, n.x - 20); y0 = Math.min(y0, n.y - 20); x1 = Math.max(x1, n.x + 170); y1 = Math.max(y1, n.y + 20); });
  return { x0, y0, x1, y1 };
}
function panBounds() {
  // keep at least ~30% of the viewport overlapping the content, so nothing can be lost off-screen
  const s = $("graph"), w = s.clientWidth, h = s.clientHeight, b = bbox(), k = G.view.k;
  return { minX: w * 0.3 - b.x1 * k, maxX: w * 0.7 - b.x0 * k, minY: h * 0.3 - b.y1 * k, maxY: h * 0.7 - b.y0 * k };
}
function withRubber(v, min, max, dim) { if (v < min) return min + rubber(v - min, dim); if (v > max) return max + rubber(v - max, dim); return v; }
function settleView(vel) {
  const b = panBounds();
  const tx = clamp(G.view.x + project(vel.x, 0.995), b.minX, b.maxX), ty = clamp(G.view.y + project(vel.y, 0.995), b.minY, b.maxY);
  G.sx.to(tx, { ...MOTION.viewport, velocity: vel.x }); G.sy.to(ty, { ...MOTION.viewport, velocity: vel.y });
}
function pinchStart(ptrs) { const [a, b] = [...ptrs.values()]; return { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, k0: G.view.k, m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v0: { ...G.view } }; }
function pinchMove(p, ptrs) {
  const [a, b] = [...ptrs.values()], r = $("graph").getBoundingClientRect();
  const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const k = clamp(p.k0 * d / p.d0, 0.25, 3), wx = (p.m0.x - r.left - p.v0.x) / p.v0.k, wy = (p.m0.y - r.top - p.v0.y) / p.v0.k;
  G.view.k = k; G.view.x = m.x - r.left - wx * k; G.view.y = m.y - r.top - wy * k; syncSprings(); applyView();
}
function zoomBy(f) {
  const s = $("graph"), cx = s.clientWidth / 2, cy = s.clientHeight / 2, k = clamp(G.view.k * f, 0.25, 3);
  const wx = (cx - G.view.x) / G.view.k, wy = (cy - G.view.y) / G.view.k;
  G.sk.to(k, MOTION.viewport); G.sx.to(cx - wx * k, MOTION.viewport); G.sy.to(cy - wy * k, MOTION.viewport);
}
function fitGraph(animate) {
  const s = $("graph"), w = s.clientWidth, h = s.clientHeight; if (!w || !h) return;
  const b = bbox(), pad = 40, k = clamp(Math.min((w - pad * 2) / (b.x1 - b.x0), (h - pad * 2) / (b.y1 - b.y0)), 0.3, 1.6);
  const x = (w - (b.x1 - b.x0) * k) / 2 - b.x0 * k, y = (h - (b.y1 - b.y0) * k) / 2 - b.y0 * k;
  if (animate) { G.sk.to(k, MOTION.viewport); G.sx.to(x, MOTION.viewport); G.sy.to(y, MOTION.viewport); }
  else { G.sk.set(k); G.sx.set(x); G.sy.set(y); }
}
function resetLayout() {
  // one progress spring moves every node from where it is to the fresh layout
  const from = new Map(G.nodes.map(n => [n.id, { x: n.x, y: n.y }]));
  G.nodes.forEach(n => { if (n.spring) { n.spring.x.stop(); n.spring.y.stop(); } });
  const tmp = G.nodes.map(n => ({ ...n })); layout(tmp, G.edges.map(e => ({ src: e.src, dst: e.dst })), true);
  const to = new Map(tmp.map(n => [n.id, { x: n.x, y: n.y }]));
  const prog = new Spring(0, p => {
    G.nodes.forEach(n => { const a = from.get(n.id), b = to.get(n.id); n.x = a.x + (b.x - a.x) * p; n.y = a.y + (b.y - a.y) * p; placeNode(n); });
  }, { ...MOTION.node, precision: 0.001 });
  prog.to(1, { onRest: () => { G.nodes.forEach(n => G.pos.set(n.id, { x: n.x, y: n.y })); fitGraph(true); } });
}

// ---- nodes: press feedback on pointer-down, 1:1 drag after the slop, toss with momentum, grab mid-flight
function nodeSprings(n) {
  if (!n.spring) n.spring = {
    x: new Spring(n.x, v => { n.x = v; placeNode(n); }, { ...MOTION.node, precision: 0.1 }),
    y: new Spring(n.y, v => { n.y = v; placeNode(n); }, { ...MOTION.node, precision: 0.1 }),
    s: new Spring(1, v => { n.scale = v; placeNode(n); }, { ...MOTION.press, precision: 0.001 }),
  };
  return n.spring;
}
function toWorld(cx, cy) { const r = $("graph").getBoundingClientRect(); return { x: (cx - r.left - G.view.x) / G.view.k, y: (cy - r.top - G.view.y) / G.view.k }; }

function wireNode(n) {
  let d = null;
  n.el.addEventListener("pointerdown", e => {
    if (e.button > 0) return;
    e.stopPropagation();
    const sp = nodeSprings(n); sp.x.stop(); sp.y.stop(); sp.x.value = n.x; sp.y.value = n.y;    // grab it where it is, even mid-flight
    sp.s.to(1.14, MOTION.press);
    const w = toWorld(e.clientX, e.clientY);
    d = { id: e.pointerId, sx: e.clientX, sy: e.clientY, gx: w.x - n.x, gy: w.y - n.y, moved: false, vt: new VelocityTracker() };
    d.vt.add(e.clientX, e.clientY);
    n.el.setPointerCapture(e.pointerId);
  });
  n.el.addEventListener("pointermove", e => {
    if (!d || e.pointerId !== d.id) return;
    d.vt.add(e.clientX, e.clientY);
    if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < DRAG_SLOP) return;
    d.moved = true;
    const w = toWorld(e.clientX, e.clientY); n.x = w.x - d.gx; n.y = w.y - d.gy; placeNode(n);
  });
  const up = e => {
    if (!d || e.pointerId !== d.id) return;
    const sp = nodeSprings(n); sp.s.to(1, MOTION.node);
    if (d.moved) {
      const v = d.vt.get(), vx = v.x / G.view.k, vy = v.y / G.view.k;
      const tx = clamp(n.x + project(vx, 0.99), -200, G.W + 200), ty = clamp(n.y + project(vy, 0.99), -200, G.H + 200);
      sp.x.value = n.x; sp.y.value = n.y;
      sp.x.to(tx, { velocity: vx, onRest: () => G.pos.set(n.id, { x: n.x, y: n.y }) }); sp.y.to(ty, { velocity: vy });
      G.pos.set(n.id, { x: tx, y: ty });
    } else if (e.type === "pointerup") selectNode(n.id, false, n.el);
    d = null;
  };
  n.el.addEventListener("pointerup", up); n.el.addEventListener("pointercancel", up);
  n.el.addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectNode(n.id, false, n.el); return; }
    const step = e.shiftKey ? 40 : 12, mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (mv) { e.preventDefault(); const sp = nodeSprings(n); sp.x.value = n.x; sp.y.value = n.y; sp.x.to(n.x + mv[0]); sp.y.to(n.y + mv[1]); G.pos.set(n.id, { x: n.x + mv[0], y: n.y + mv[1] }); }
  });
}

function highlight(ids, edgeSel) {
  const on = !!ids;
  G.nodes.forEach(n => { n.el.classList.toggle("dim", on && !ids.has(n.id)); n.el.classList.toggle("sel", on && G.sel === n.id); });
  G.edges.forEach(e => { if (!e.line) return; e.line.classList.toggle("dim", on && !(edgeSel ? e === edgeSel : ids.has(e.src) && ids.has(e.dst) && (e.src === G.sel || e.dst === G.sel))); e.line.classList.toggle("sel", e === edgeSel); });
}
function selectNode(id, center, origin) {
  const n = G.byId.get(id); if (!n) { openEntity(id, origin); return; }
  G.sel = id; const ids = new Set([id]); n.edges.forEach(e => { ids.add(e.src); ids.add(e.dst); });
  highlight(ids);
  if (center) { const s = $("graph"); G.sx.to(s.clientWidth * 0.4 - n.x * G.view.k, MOTION.viewport); G.sy.to(s.clientHeight / 2 - n.y * G.view.k, MOTION.viewport); }
  if (n.type === "document") openSource({ caseId: state.case, doc: n.name, kind: "Source document" }, origin || n.el);
  else openEntity(id, origin || n.el);
}
function selectEdge(e, origin) { G.sel = null; highlight(new Set([e.src, e.dst]), e); openEdge(e.ref, origin); }
function clearSelection() { G.sel = null; highlight(null); }
function graphSearch() {
  const q = $("gSearch").value.trim().toLowerCase();
  G.nodes.forEach(n => n.el.classList.toggle("match", !!q && n.name.toLowerCase().includes(q)));
  if (!q) { highlight(null); if (G.mode === "list") renderGraphList(); return; }
  const ids = new Set(G.nodes.filter(n => n.name.toLowerCase().includes(q)).map(n => n.id));
  highlight(ids.size ? ids : new Set(["__none"]));
  if (G.mode === "list") renderGraphList();
}

function setGraphMode(m) {
  G.mode = m;
  $("gViewCanvas").classList.toggle("on", m === "canvas"); $("gViewList").classList.toggle("on", m === "list");
  $("gViewCanvas").setAttribute("aria-pressed", String(m === "canvas")); $("gViewList").setAttribute("aria-pressed", String(m === "list"));
  $("graphStage").hidden = m !== "canvas"; $("graphList").hidden = m !== "list";
  if (m === "list") renderGraphList(); else requestAnimationFrame(() => fitGraph(false));
}
function renderGraphList() {
  const box = $("graphList"); box.replaceChildren(); const q = $("gSearch").value.trim().toLowerCase();
  const byNode = new Map();
  G.edges.filter(e => e.kind !== "mention").forEach(e => { [e.src, e.dst].forEach(id => { if (!byNode.has(id)) byNode.set(id, []); byNode.get(id).push(e); }); });
  const ents = G.nodes.filter(n => byNode.has(n.id) && (!q || n.name.toLowerCase().includes(q))).sort((a, b) => b.count - a.count);
  if (!ents.length) box.append(el("p", "empty-line", "No relationships match."));
  ents.forEach(n => {
    const grp = el("div", "rel-group"); const h = el("h4"); const dot = el("span", "dot"); dot.style.cssText = `width:9px;height:9px;border-radius:50%;background:var(--n-${n.type})`;
    h.append(dot, document.createTextNode(n.name), el("span", "tag", n.type)); grp.append(h);
    byNode.get(n.id).forEach(e => {
      const other = e.src === n.id ? e.dst : e.src;
      const b = btn("rel", null, ev => openEdge(e.ref, ev.currentTarget));
      b.append(el("span", "ev-badge " + (e.kind === "explicit" ? "ev-direct" : e.kind === "uncertain" ? "ev-conflict" : "ev-indirect"), KIND_TEXT[e.kind].short), el("span", "lbl", e.label), el("span", null, entName(other)));
      grp.append(b);
    });
    box.append(grp);
  });
}

// ================================================================== timeline
async function ensureTimeline() {
  if (!state.timeline) {
    state.timeline = await api(`/api/timeline/${encodeURIComponent(state.case)}`);
    const t = state.timeline;
    const fill = (id, vals, all) => { $(id).replaceChildren(new Option(all, ""), ...vals.map(v => new Option(v, v))); };
    fill("fPerson", t.people, "All people"); fill("fLoc", t.locations, "All locations"); fill("fType", t.doc_types, "All document types"); fill("fDoc", t.documents, "All documents");
    t.dates = [...new Set(t.events.filter(e => e.date).map(e => e.date))].sort();
    const n = Math.max(0, t.dates.length - 1);
    ["rangeA", "rangeB"].forEach(id => { $(id).max = n; });
    $("rangeA").value = 0; $("rangeB").value = n; $("tlRange").hidden = t.dates.length < 2;
  }
  return state.timeline;
}
async function loadTimeline() { const at = state.case; await ensureTimeline(); if (at === state.case) { onRange(); } }
function fmtDate(iso, opts = { weekday: "short", day: "numeric", month: "short", year: "numeric" }) { return new Date(iso + "T00:00:00").toLocaleDateString(undefined, opts); }

function onRange(e) {
  const t = state.timeline; if (!t) return;
  let a = +$("rangeA").value, b = +$("rangeB").value;
  if (a > b) { if (e && e.target.id === "rangeA") { a = b; $("rangeA").value = a; } else { b = a; $("rangeB").value = b; } }
  const n = Math.max(1, t.dates.length - 1);
  $("rangeFill").style.left = `${(a / n) * 100}%`; $("rangeFill").style.right = `${100 - (b / n) * 100}%`;
  $("rangeFrom").textContent = t.dates[a] ? fmtDate(t.dates[a]) : ""; $("rangeTo").textContent = t.dates[b] ? fmtDate(t.dates[b]) : "";
  $("rangeA").setAttribute("aria-valuetext", $("rangeFrom").textContent); $("rangeB").setAttribute("aria-valuetext", $("rangeTo").textContent);
  renderTimeline();
}

function renderTimeline() {
  const t = state.timeline; if (!t) return;
  const fp = $("fPerson").value, fl = $("fLoc").value, ft = $("fType").value, fd = $("fDoc").value;
  const lo = t.dates[+$("rangeA").value], hi = t.dates[+$("rangeB").value];
  const evs = t.events.filter(e => ($("fMeta").checked || e.kind === "event")
    && (!fp || e.entity_names.includes(fp)) && (!fl || e.entity_names.includes(fl))
    && (!ft || e.doc_type === ft) && (!fd || e.doc === fd) && (!$("fFlagged").checked || e.flags.length)
    && (!e.date || !lo || (e.date >= lo && e.date <= hi)));
  const box = $("timeline"); box.replaceChildren();
  const people = new Set(t.people);
  const row = (e) => {
    const approx = e.certainty !== "exact";
    // a div with button semantics, because it contains its own person buttons
    const r = el("div", "ev" + (e.flags.length ? " flagged" : "") + (approx ? " approx" : ""));
    r.tabIndex = 0; r.setAttribute("role", "button"); r.setAttribute("aria-label", `${e.time || "time not stated"}: ${e.description}`);
    r.addEventListener("keydown", ev => { if ((ev.key === "Enter" || ev.key === " ") && ev.target === r) { ev.preventDefault(); r.click(); } });
    const tm = el("div", "tm", e.time || "—"); tm.append(el("small", null, e.time ? (approx ? e.certainty : "") : "time not stated"));
    const body = el("div"); body.append(el("div", "desc", e.description));
    const orig = el("div", "orig"); const q = el("q", null, e.original); orig.append(el("span", null, "Source wording:"), q, el("span", null, `· ${e.doc} line ${e.start}`));
    orig.append(el("span", "cert " + e.certainty.split(" ")[0], e.certainty)); if (e.kind === "document date") orig.append(el("span", "cert", "document date"));
    body.append(orig);
    if (approx && e.reason) body.append(el("div", "orig", "How placed: " + e.reason));
    e.flags.forEach(f => body.append(el("div", "warn", f)));
    const ppl = e.entity_names.filter(x => people.has(x));
    if (ppl.length) { const pw = el("div", "people"); ppl.forEach(p => { const pb = el("span", "person", p); pb.setAttribute("role", "button"); pb.tabIndex = 0; const pick = ev => { ev.stopPropagation(); $("fPerson").value = $("fPerson").value === p ? "" : p; renderTimeline(); toast($("fPerson").value ? `Showing events involving ${p}` : "Showing all people"); }; pb.addEventListener("click", pick); pb.addEventListener("keydown", ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pick(ev); } }); pw.append(pb); }); body.append(pw); }
    r.append(tm, el("div", "rail"), body);
    r.addEventListener("click", () => {
      document.querySelectorAll(".ev.active").forEach(x => x.classList.remove("active")); r.classList.add("active");
      openSource({ caseId: e.case, doc: e.doc, start: e.start, end: e.end, kind: "Timeline event" + (e.time ? " · " + e.time : "") }, r);
    });
    return r;
  };
  let day = null;
  evs.filter(e => e.date).forEach(e => {
    if (e.date !== day) { day = e.date; const h = el("div", "tl-day", fmtDate(e.date, { weekday: "long", day: "numeric", month: "long", year: "numeric" })); const cnt = evs.filter(x => x.date === day).length; h.append(el("small", null, plural(cnt, "event"))); box.append(h); }
    box.append(row(e));
  });
  const vague = evs.filter(e => !e.date);
  if (vague.length) { const h = el("div", "tl-day", "Not placed"); h.append(el("small", null, "vague or undated wording; order cannot be established")); box.append(h); vague.forEach(e => box.append(row(e))); }
  if (!evs.length) box.append(emptyState("No events match", "Try widening the date range or clearing a filter. Events not found in the indexed documents cannot be shown."));
}

// ================================================================== gaps
async function fetchGaps() { const r = await api(`/api/gaps/${encodeURIComponent(state.case)}`); state.gaps = r.gaps; return r.gaps; }
async function refreshGapCount() { try { const g = await fetchGaps(); const n = g.filter(x => x.status === "open" || x.status === "relevant").length; $("gapCount").textContent = n || ""; } catch (e) { /* non-essential */ } }
async function loadGaps() {
  const gaps = await fetchGaps(); const box = $("gaps"); box.replaceChildren();
  if (!gaps.length) { box.append(emptyState("No gaps yet", "Ask questions in Ask ForensicQuery. Each answer lists the records it would need and could not find.")); return; }
  const byQ = new Map(); gaps.forEach(g => { if (!byQ.has(g.question)) byQ.set(g.question, []); byQ.get(g.question).push(g); });
  byQ.forEach((gs, q) => { const grp = el("div", "gap-group"); const h = el("h4"); h.append(el("span", null, "For the question "), document.createTextNode(`“${q}”`)); grp.append(h); gs.forEach(g => grp.append(renderGap(g))); box.append(grp); });
}

// ================================================================== brief
async function loadBrief() {
  const ai = $("briefAI").checked ? "&ai=1" : "", c = encodeURIComponent(state.case);
  $("briefMd").href = `/api/brief/${c}?format=md${ai}`;
  $("briefHtml").href = `/api/brief/${c}?format=html${ai}`;
  $("briefFrame").src = `/api/brief/${c}?format=html${ai}&t=${Date.now()}`;
  try {
    const b = await api(`/api/brief/${c}`);
    const kv = $("briefMeta"); kv.replaceChildren();
    [["Generated", b.generated_at], ["Collection version", b.collection_version], ["Documents", b.documents.length], ["Sourced events", b.events.length],
     ["Open gaps", b.gaps.length], ["Conflicts", b.conflicts.length], ["AI summary", ai ? "included, labelled as AI-generated" : "not included"]]
      .forEach(([k, v]) => kv.append(el("dt", null, k), el("dd", null, String(v))));
    renderNotes(b.notes);
  } catch (e) { toast("Could not load brief details: " + e.message); }
}
function renderNotes(notes) {
  const l = $("noteList"); l.replaceChildren();
  if (!notes.length) l.append(el("p", "empty-line", "No investigator notes yet."));
  notes.slice().reverse().forEach(n => { const d = el("div", "note", n.text); d.append(el("small", null, "Investigator note · " + n.at)); l.append(d); });
}
async function addNote(e) {
  e.preventDefault(); const t = $("note").value.trim(); if (!t) return;
  try { const r = await post(`/api/notes/${encodeURIComponent(state.case)}`, { text: t }); $("note").value = ""; renderNotes(r.notes); loadBrief(); toast("Note added to the brief"); }
  catch (err) { toast("Could not save note: " + err.message); }
}

// ================================================================== command palette
const cmd = { open: false, items: [], idx: 0, spring: null, origin: null };
function openCmd() {
  cmd.open = true; cmd.origin = document.activeElement; $("cmdLayer").hidden = false;
  const box = $("cmdLayer").firstElementChild;
  if (!cmd.spring) cmd.spring = new Spring(0, p => { box.style.opacity = String(p); box.style.transform = `translateY(${(1 - p) * -8}px) scale(${0.98 + 0.02 * p})`; }, { ...MOTION.popover, precision: 0.001 });
  cmd.spring.to(1, MOTION.popover);
  $("cmdInput").value = ""; renderCmd(); $("cmdInput").focus();
}
function closeCmd() {
  if (!cmd.open) return; cmd.open = false;
  cmd.spring.to(0, { ...MOTION.dismiss, onRest: () => { if (!cmd.open) $("cmdLayer").hidden = true; } });
  if (cmd.origin && document.contains(cmd.origin)) cmd.origin.focus({ preventScroll: true });
}
function cmdItems(q) {
  const out = [], lq = q.toLowerCase(), match = s => !lq || s.toLowerCase().includes(lq);
  if (q) out.push({ grp: "Ask", label: `Ask: ${q}`, hint: state.case, run: () => ask(q) });
  Object.entries(VIEWS).filter(([, t]) => match(t)).forEach(([k, t]) => out.push({ grp: "Go to", label: t, hint: "view", run: () => showView(k) }));
  (state.caseInfo?.documents || []).filter(d => match(d.title) || match(d.doc)).forEach(d => out.push({ grp: "Documents", label: d.title, hint: d.doc, run: () => { showView("library"); openLibDoc(d.doc); } }));
  (state.graph?.entities || []).filter(e => q && match(e.name)).slice(0, 8).forEach(e => out.push({ grp: "Entities", label: e.name, hint: e.type, run: () => openEntity(e.id) }));
  (SAMPLES[state.case] || []).filter(([s]) => q && match(s)).forEach(([s]) => out.push({ grp: "Suggested questions", label: s, hint: "ask", run: () => ask(s) }));
  state.cases.filter(c => c.id !== state.case && (match(c.id) || match(c.title))).forEach(c => out.push({ grp: "Switch case", label: `${c.id}: ${c.title}`, hint: "case", run: () => selectCase(c.id) }));
  return out;
}
function renderCmd() {
  const q = $("cmdInput").value.trim(); cmd.items = cmdItems(q); cmd.idx = 0;
  if (!state.graph && q) ensureGraph().then(() => { if (cmd.open && $("cmdInput").value.trim() === q) { cmd.items = cmdItems(q); paintCmd(); } }).catch(() => {});
  paintCmd();
}
function paintCmd() {
  const ul = $("cmdList"); ul.replaceChildren(); let grp = null;
  cmd.items.forEach((it, i) => {
    if (it.grp !== grp) { grp = it.grp; const g = el("li", "grp", grp); g.setAttribute("role", "presentation"); ul.append(g); }
    const li = el("li"); li.id = "cmd-" + i; li.setAttribute("role", "option"); li.setAttribute("aria-selected", String(i === cmd.idx));
    li.append(el("span", null, it.label), el("small", null, it.hint));
    li.addEventListener("pointerdown", e => e.preventDefault());
    li.addEventListener("click", () => runCmd(i)); li.addEventListener("pointermove", () => { if (cmd.idx !== i) { cmd.idx = i; markCmd(); } });
    ul.append(li);
  });
  if (!cmd.items.length) ul.append(el("li", "grp", "Nothing matches"));
  $("cmdInput").setAttribute("aria-activedescendant", cmd.items.length ? "cmd-0" : "");
}
function markCmd() { $("cmdList").querySelectorAll("li[role=option]").forEach(li => li.setAttribute("aria-selected", String(li.id === "cmd-" + cmd.idx))); const a = $("cmd-" + cmd.idx); if (a) { a.scrollIntoView({ block: "nearest" }); $("cmdInput").setAttribute("aria-activedescendant", a.id); } }
function runCmd(i) { const it = cmd.items[i]; if (!it) return; cmd.origin = null; closeCmd(); it.run(); }
$("cmdInput").addEventListener("input", renderCmd);
$("cmdInput").addEventListener("keydown", e => {
  if (e.key === "ArrowDown") { e.preventDefault(); cmd.idx = Math.min(cmd.items.length - 1, cmd.idx + 1); markCmd(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); cmd.idx = Math.max(0, cmd.idx - 1); markCmd(); }
  else if (e.key === "Enter") { e.preventDefault(); runCmd(cmd.idx); }
});
$("cmdLayer").addEventListener("pointerdown", e => { if (e.target === $("cmdLayer")) closeCmd(); });

init().catch(e => { document.body.prepend(Object.assign(el("div", "reader-err", "ForensicQuery could not start: " + e.message), { role: "alert" })); });
