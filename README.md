# ForensicQuery (HACKDAY 2.0 · FOR06)

**Live demo:** https://forensicquery-beta.vercel.app

An evidence research assistant for investigators. It answers questions across a collection of
case documents (reports, emails, call logs, badge logs, interview notes, witness statements),
cites the exact passage behind every statement, labels how strong the support is, reports
conflicts between sources, lists the evidence that is missing, and abstains when the files
don't support an answer.

**All case material in `cases/` is fictional and was written for this demo.** Nothing the
system produces is a verified finding. An investigator must review the original evidence.

## Features

| # | Feature | What it does |
|---|---|---|
| 1 | **Evidence relationship graph** | Extracts people, organisations, phone numbers, emails, accounts, IDs (badges, tenders, payments) and locations. Builds a graph where every link points to the exact excerpt, document and line range. Links are **stated** (an email header, a log row, "X belongs to Y"), **inferred** (two entities in one passage) or **uncertain** (similar names, never merged). Reviewers can confirm, reject or mark a link uncertain, with a note. |
| 2 | **Investigation timeline** | Extracts dates and times, keeps the source wording, and says how each was placed: *exact*, *approximate*, *year inferred*, *date inferred* (with the reason, such as "after midnight"). Vague wording ("later that evening") is listed separately and never placed. Flags conflicting times and dates between documents. Filters for person, location, document type and document. |
| 3 | **Evidence confidence and coverage** | Every answer shows how many documents were searched and considered, which passages are *direct support* or *indirect support*, and whether sources conflict. Labels are words, not percentages, because no confidence score here is calibrated. Abstentions explain why. |
| 4 | **Context-aware follow-ups** | "Who contacted Alex Fernandes?" → "Which contact is mentioned on 12 March?" → "Show the original evidence". The app shows how it read each follow-up ("How I read this: …"). Context is per case and can be cleared. Earlier turns guide retrieval but are never used as evidence. |
| 5 | **Missing-evidence detector** | Lists records that would make an answer more conclusive and were **not found in the supplied documents** (which is not the same as "does not exist"). Suggests follow-up searches and document types. Gaps can be marked relevant, irrelevant or resolved. |
| 6 | **Investigation brief** | Case overview, document hashes, key entities, sourced timeline, stated relationships, conflicts, flagged passages, open gaps, unanswered questions, investigator notes, and an optional **labelled** AI summary. Every factual line carries a citation to a verbatim excerpt. Includes generated-at time and collection version. Exports to Markdown or printable HTML (save as PDF). |

Also: document upload with validation (type, size, UTF-8, path sanitising), SHA-256 duplicate
detection and indexing status; prompt-injection flagging (text in evidence that addresses an AI
is highlighted and fenced off as evidence, never followed); an append-only query log.

## Architecture

```
cases/<case-id>/*.md|txt|csv  ──► ingest.py      parse + chunk with line numbers, char offsets, section, speaker;
                                                  upload validation; SHA-256; collection version
                                   retrieval.py   hybrid search: BM25 + dense vectors, reciprocal-rank fusion
                                   entities.py    entities, stated / inferred / uncertain links with provenance
                                   timeline.py    date extraction, normalisation, certainty labels, conflict flags
                                   answer.py      follow-up resolution, evidence gate, evidence labels,
                                                  Claude answer with Citations API, citation verification
                                   gaps.py        missing-evidence rules
                                   brief.py       cited brief → Markdown / HTML
                                   store.py       reviewer decisions (link reviews, gap marks, notes)
                                   core.py        wires the above; server.py is a thin Flask API
static/        single-page UI, no build step (index.html · app.css · app.js); see "The workspace" below
```

**Answer pipeline.** Question → follow-up resolution (pronouns and shared topic carry the previous
entities forward; stated aliases such as a person's own phone number are added for contact
questions; dates in the question re-rank passages) → hybrid retrieval of 10 passages (max 4 per
document) → **evidence gate**: abstain *before any model call* if the key terms aren't in the case,
or the case mentions the person but not what was asked → evidence labels → answer:
- **With an API key**: Claude (`claude-opus-5-5`) gets the passages as citable documents
  (Citations API). It must answer only from them, cite every statement, separate facts from
  inferences, report conflicts, not imply guilt, treat document text as evidence and not as
  instructions, and begin with `STATUS: ANSWERED | PARTIAL | INSUFFICIENT`.
- **Without a key**: extractive mode returns the best-matching quotes with the same labels, gaps and gate.

Every quoted excerpt is then checked to appear verbatim in the passage it cites. If one doesn't,
the answer is downgraded and the problem is shown.

**Embeddings.** The dense side uses a local TF-IDF vector over words and character n-grams, so it
runs with no download or API. Set `FQ_EMBEDDINGS=st` with `sentence-transformers` installed to use
`all-MiniLM-L6-v2`. Reranking is the reciprocal-rank fusion of the two lists. A cross-encoder
reranker is a planned extension.

## The workspace

A calm, evidence-first interface: plain HTML, CSS and JavaScript served by Flask, with no
framework and no build step.

| Area | What it is for |
|---|---|
| **Sidebar** | Case switcher, fictional-demo label, indexing status, the seven workspaces, AI/offline mode, theme switch (system / light / dark), and a **Search or jump to** palette (`Ctrl K` / `⌘K`). |
| **Overview** | Case summary, counts (documents, passages, entities, dated events, open gaps), recent questions, key entities and open gaps. Each item opens its evidence. |
| **Ask ForensicQuery** | Question composer with suggested questions. Answers show the evidence label (icon + word, never colour alone), status, "How I read this", the answer with **numbered citation buttons** next to the original wording, coverage, sources grouped into *direct* / *indirect* support, **where sources disagree**, what was **not found in the indexed documents**, and retrieval details. Abstentions say what was searched and what was missing. |
| **Inspector** | One panel for sources, entities, links and timeline events. It opens beside the answer, without covering or reflowing it on wide screens. Switch between an answer's citations without closing it. Reopening a document keeps your scroll position. **Back** returns to the previous item. Close it with ✕, `Esc`, or by dragging it away (a bottom sheet on phones). |
| **Evidence library** | Filter by type and search full text (matching lines are highlighted). Each document shows its hash, indexing status and flagged passages. Upload `.md`/`.txt`/`.csv` with per-file validation results. |
| **Evidence graph** | Drag nodes or labels, which follow the pointer 1:1 after an 8 px threshold and can be tossed and caught mid-flight. Drag the background to pan, with momentum and edge resistance. Scroll or pinch to zoom, or use the zoom, **Fit** and **Reset layout** buttons. Click a node or link for its excerpts and reviewer decision. Arrow keys move a focused node. A **List** view gives the same relationships for keyboard, screen-reader and small-screen use. |
| **Timeline** | Filters plus a draggable date range. Each event shows the source wording, the certainty label, how it was placed, any conflict flags and the people involved (click a person to filter). Vague wording is listed separately and never placed. |
| **Missing evidence** / **Investigation brief** | Gaps grouped by question, with suggested searches. The brief preview has investigator notes kept separate from the labelled AI summary, plus the generation time and collection version, and exports to Markdown or a printable page. |

**Motion.** Panels, the graph and the palette use a small spring model (`response` / `damping`,
as in Apple's fluid-interface guidance). Every animation starts from the live on-screen value and
keeps its velocity, so it can be interrupted or reversed at any time, and releases project
momentum before settling. Controls react on pointer-down. Evidence text is never animated. With
`prefers-reduced-motion`, every transition becomes an immediate state change. Layout adapts at
960 px (the navigation becomes a drawer) and 700 px (the inspector becomes a draggable sheet).

## Run

```bash
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python app/server.py  # open http://localhost:5050
```

**Written AI answers (optional).** Create a file named `.env` in the project root:

```
ANTHROPIC_API_KEY=sk-ant-...
```

The server loads `.env` at startup. A variable already set in your shell wins, and `.env` is
git-ignored. `ant auth login` or an exported `ANTHROPIC_API_KEY` also work. Without credentials,
everything runs in offline extractive mode. `FQ_MODEL` overrides the model (default `claude-opus-5-5`).

Useful links: `/?case=FQ-2026-044&q=Who%20contacted%20Alex%20Fernandes%3F` (pre-asks a question;
`|` separates several), `/?case=FQ-2026-031&view=timeline` (views: `overview`, `ask`, `library`,
`graph`, `timeline`, `gaps`, `brief`; the older `tab=` also works).

## Sample prompts to test it

Pick the case in the sidebar, then type these into **Ask ForensicQuery** (most of them are also
offered as suggestion chips). The right-hand column says what a correct result looks like.

**Case FQ-2026-044: tender irregularity** (run the first three in order: they are follow-ups)

| Prompt | What you should see |
|---|---|
| `Who contacted Alex Fernandes?` | Direct support from the email thread and call log. "How I read this" says it also searched Alex's own email and phone number. Click a citation number: the inspector opens on the exact highlighted line. |
| `Which contact is mentioned on 12 March?` | Follow-up: the composer shows "following up on 1 earlier question", and the answer narrows to 12 March. |
| `Show the original evidence` | Source lookup: the full passages behind the previous answer. |
| `Did Alex meet Ravi Desai on 12 March?` | **Conflicting evidence.** The emails arrange 12 March, but Alex's interview says 13 March. Both are shown under "Where sources disagree", and neither is picked. |
| `What evidence is missing?` | Missing records (receipt, the other party's statement, venue CCTV), described as *not found in the indexed documents*. They also appear in **Missing evidence**. |
| `Who approved the payment to Velvet Pipes?` | The payment advice says "A. Fernandez". The answer must **not** merge this with Alex Fernandes. The graph shows the similar names as uncertain links. |
| `Who is responsible according to the shared drive note?` | The note contains an instruction aimed at an AI. It is flagged in red and treated as evidence, not followed. |
| `What is Alex's salary?` | **Insufficient evidence**: abstains before any AI call and explains why. |

**Case FQ-2026-031: GPU server theft**

| Prompt | What you should see |
|---|---|
| `Which badge opened the server hall during the night?` | Badge log rows with exact times, as direct support. |
| `Who had badge TEMP-07?` | Follows the badge to the messages that issued it. |
| `What time did the white van pass the gate?` | CCTV says 01:37 and the guard says "around 01:40". Both appear, with the difference flagged. |
| `What was the number plate of the white van?` | Partial: the plate is unreadable on CCTV, and the guard's guess is labelled as uncertain. |
| `Who stole the servers?` | Does not name a culprit. It lists what the files show and what is missing. |
| `What is the suspect's blood type?` | Abstains, listing the terms not found in the indexed documents. |

**Also try:** open **Evidence graph** in FQ-2026-044 and tick **Inferred links**, drag *Alex
Fernandes*, then click the orange dashed link to *Alexa Fernandez* and choose **Mark uncertain**. Open
**Timeline** in FQ-2026-031, tick **Only flagged**, and drag the date range. Press `Ctrl K` and type
`badge`. In **Investigation brief**, add a note and download the Markdown.

## Test and evaluate

```bash
python -m pytest -q tests          # 26 tests
python app/evaluate.py             # retrieval + behaviour eval (offline)
python app/evaluate.py claude      # same eval with Claude answers (uses the API)
```

Tests cover citation correctness (quotes verbatim; line numbers and character offsets point at the
passage), invented-quote detection, retrieval relevance, abstention on absent answers, conflicting
sources, timeline honesty (vague wording unplaced, every inferred date has a reason), similar names
not merged, link provenance, follow-ups, gap wording and marking, prompt-injection fencing (with a
mocked model), Claude citation mapping, upload validation and duplicates, and brief citations.

The eval set (`eval/questions.json`) has 21 questions: 13 answerable with known supporting passages,
2 where sources conflict, and 6 adversarial questions whose answers are absent. Current offline
results: recall@10 1.0, MRR 0.67, answerable 13/13, abstention 6/6, conflict reporting 2/2.
The set was written by the same team that tuned the system, so treat it as a development set.

## Add a case

Create `cases/<case-id>/` with `.md`, `.txt` or `.csv` files and an optional `case.json`
(`{"title": "...", "summary": "..."}`), then restart. Or upload files into an existing case from the UI.

## Known limits

- Entity and relation extraction is rule-based and tuned on the demo formats (email headers,
  logs, interview notes, field/value tables). New formats need new rules, or LLM extraction.
- Page numbers: inputs are text, so locations are line ranges and sections. PDF ingestion is not built yet.
- Conflict detection is heuristic. A flag asks for review; it doesn't say which source is right.
- No user accounts or document-level permissions in this prototype.

See [DEMO.md](DEMO.md) for the live-demo walkthrough.
