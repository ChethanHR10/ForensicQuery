# ForensicQuery (HACKDAY 2.0 · FOR06)

Ask questions across case files and get answers that cite their sources, or a clear
"insufficient evidence" when the files don't support an answer.

**All case data in `cases/` is fictional and was written for this demo.**
Answers are search aids, not proof of who did anything.

## How it works
1. **Ingest**: every file in `cases/<case-id>/` (Markdown, text, CSV) is split into small
   passages with line numbers: paragraphs, table rows, chat lines and log rows.
2. **Retrieve**: BM25 keyword search with a small forensic synonym list finds the top 8 passages
   (at most 3 per document, so evidence from different sources shows up).
3. **Evidence gate**: if the best match is weak, or fewer than half the question's key terms
   appear in any passage, the system abstains *before* calling the AI and says which terms
   no file mentions.
4. **Answer**: the passages go to Claude as citable documents (Citations API). Claude must
   answer only from them, cite every fact, separate facts from inferences, flag conflicts
   between documents, never imply guilt, and start with a status:
   `ANSWERED`, `PARTIAL` or `INSUFFICIENT`. An answer with no citations is never shown as `ANSWERED`.
5. **Trace**: clicking a citation opens the source file with the cited lines highlighted.
   Every query is appended to `logs/queries.jsonl` with the passages it cited.

Without an API key the app runs in **offline extractive mode**: it shows the matching
passages with citations and the same evidence gate, but writes no summary.

## Run
```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
export ANTHROPIC_API_KEY=...   # optional; or `ant auth login`
python app/server.py           # http://localhost:5050
```
Deep link a question: `http://localhost:5050/?q=Who%20had%20badge%20TEMP-07%3F`

## Try these
- Which badge opened the server hall during the night? *(answered from the badge log)*
- What was the number plate of the white van? *(partial: only "KA-05", and the guard is unsure)*
- Who stole the servers? *(insufficient: the files place badge TEMP-07 but don't identify a person)*
- What is the suspect's blood type? *(abstains before the AI: no file mentions blood)*

## Add a case
Drop files into `cases/<new-case-id>/` and restart. No other setup.

## Evaluate
`python app/eval.py` runs a set of questions with expected outcomes and reports how many
behave correctly (answer vs. abstain).
