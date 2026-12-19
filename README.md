# ForensicQuery (HACKDAY 2.0 · FOR06)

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
static/        single-page UI (Ask · Evidence graph · Timeline · Missing evidence · Brief + document viewer)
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

## Run

```bash
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
ant auth login        # optional, enables written AI answers; or set ANTHROPIC_API_KEY
python app/server.py  # open http://localhost:5050
```

Without credentials everything works in offline extractive mode.

Useful links: `/?case=FQ-2026-044&q=Who%20contacted%20Alex%20Fernandes%3F` (pre-asks a question,
`|` separates several), `/?case=FQ-2026-031&tab=timeline`.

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
