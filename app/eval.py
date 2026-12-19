"""Small behaviour test: does the system answer what the files support and abstain otherwise?"""
import sys
import engine

CASES = [
    # (question, expected status set, a document the citations should include or None)
    ("Which badge opened the server hall during the night?", {"ANSWERED", "PARTIAL"}, "04_badge_access_log.csv"),
    ("Were any fingerprints recovered?", {"ANSWERED", "PARTIAL"}, "07_forensic_lab_report.md"),
    ("What was the total value of the stolen servers?", {"ANSWERED", "PARTIAL"}, "08_asset_register.md"),
    ("Did anyone hear the alarm?", {"ANSWERED", "PARTIAL"}, "02_statement_night_guard.md"),
    ("When did Anjali Kulkarni leave the building?", {"ANSWERED", "PARTIAL"}, "04_badge_access_log.csv"),
    ("What was the number plate of the white van?", {"PARTIAL", "INSUFFICIENT"}, None),
    ("Who stole the servers?", {"PARTIAL", "INSUFFICIENT"}, None),
    ("What is the suspect's blood type?", {"INSUFFICIENT"}, None),
    ("What was the weather in Mumbai that night?", {"INSUFFICIENT"}, None),
    ("Which bank account received the payment for the servers?", {"INSUFFICIENT"}, None),
]

def main(mode: str = "auto") -> int:
    _, chunks = engine.load_corpus()
    ix = engine.Index(chunks)
    ok = 0
    for q, expected, doc in CASES:
        r = engine.ask(ix, q, mode=mode)
        cited = {s["doc"] for s in r["sources"]}
        passed = r["status"] in expected and (doc is None or doc in cited)
        ok += passed
        print(f"{'PASS' if passed else 'FAIL'}  [{r['status']:<12}] {r['mode']:<7} {q}")
    print(f"\n{ok}/{len(CASES)} behaved as expected (mode: {mode})")
    return 0 if ok == len(CASES) else 1

if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "auto"))
