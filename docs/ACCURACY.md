# Detector accuracy: what was measured and what it means

Everything below is a **fixture** measurement: small, synthetic, and written by the project that wrote the detectors. None of it
measures accuracy on real repositories. The measurements below come from targeted accuracy runs; they were not regenerated as
part of the latest full-suite run. The latest full-suite, typecheck, build and packaging results are in `QUALITY-AND-VERIFICATION.md`. The tests
named below print their own current figures (`TIER-ACCURACY`, `NEAR-THRESHOLD-SWEEP`, `NEAR-MARGIN`) when you run them.

## Held-out labelled fixtures (`test/fixtures/heldout.ts`, `test/accuracy-heldout.test.ts`)
- 25 fixtures (TS, TSX, JS, Python, mixed), 15 labelled positives, 10 labelled negatives (intentionally parallel code, overloads, adapters, tiny one-liners, tests, polymorphic Python methods, entry points, type/JSX-only imports).
- Written after the rules were frozen; no threshold or heuristic was tuned on them. After the first run two **fixture** mistakes were corrected (a pair label in the wrong alphabetical order, and a React fixture with no file importing `App.tsx`); no rule was changed.
- Result recorded on the first corrected run (labels are `rule|file` or `dup|fileA~fileB`). The duplicate rules are pooled in this table; the per-tier scoring is in the next section.

| Detector | TP | FP | FN | Precision | Recall |
| --- | --- | --- | --- | --- | --- |
| duplicate family (duplicate-body, similar-structure, near-duplicate pooled) | 5 | 0 | 0 | 1.00 | 1.00 |
| redundant-wrapper | 3 | 0 | 0 | 1.00 | 1.00 |
| dead-export | 1 | 0 | 0 | 1.00 | 1.00 |
| orphan-file | 1 | 0 | 0 | 1.00 | 1.00 |
| unused-import | 1 | 0 | 0 | 1.00 | 1.00 |
| unresolved-import | 1 | 0 | 0 | 1.00 | 1.00 |
| suppression | 2 | 0 | 0 | 1.00 | 1.00 |
| circular-dependency | 1 | 0 | 0 | 1.00 | 1.00 |

## Per-tier scoring (`test/fixtures/tiers.ts`, `test/accuracy-tiers.test.ts`)
Each duplicate tier is scored on its own labels and never pooled: exact (`duplicate-body`), structural (`similar-structure`), near
(`near-duplicate`), repeated business logic (`repeated-logic`) and `redundant-wrapper`. The fixture file `tiers.ts` holds the labelled positive and
negative cases (`tierCases`). The test asserts, as a regression floor, that no tier has an unlisted false positive or a false negative, that every
tier has at least one labelled positive, and that tiers are exclusive on identical code (an exact duplicate is not also reported as
structural or near). The test prints the per-tier table when it runs; that output, not this file, is the current figure.

**Documented false positive (the only one listed).** Two three-statement functions that differ only by a string literal are
structurally identical, and the structural tier has no semantic-size floor above 40 tokens, so `similar-structure` reports them
(fixture `repeated-: two functions that only share a trivial two-line preamble`). It is kept in the test's `KNOWN_FALSE_POSITIVES`
list, and a second test fails if it stops occurring, so a fix cannot leave a stale entry behind.

## Threshold review
`test/threshold-sensitivity.test.ts` and `test/thresholds.test.ts` measure the labelled fixtures at a range of settings and pin the
margins, so changing a threshold is a visible decision. They **do not calibrate** anything against real code.

| Threshold | Default | What the review shows | What it cannot show |
| --- | --- | --- | --- |
| `nearDuplicateThreshold` | 0.82 | Sweep over 0.5, 0.6, 0.7, 0.75, 0.8, 0.82, 0.85, 0.9, 0.95, 1. At 0.5 the labelled negative (a max/sum pair) becomes a false positive; at 1 the labelled positive is missed. The test requires the default to give TP 1 / FP 0 / FN 0, to sit inside a plateau of at least four settings, and the positive to score at least 0.05 above the default. | Based on **one** near positive and **one** near negative. The margin is narrow by construction. Real code may behave differently. |
| Short-function floors | 120 characters (exact), 40 tokens (structural, near) | `thresholds.test.ts` pins the exact-text boundary (119 normalised characters are not compared, 120 are) and that identical getters, accessors and one-liners are never reported by any tier. `threshold-sensitivity.test.ts` measures the structural floor over 1 to 10 statements: reporting is monotonic, a one-statement body is never reported with a short signature, and the first reported size must not exceed six statements. | **Measured limitation:** the 40-token floor counts the declaration too, so a one-statement body *is* reported when the signature is long and typed. This is recorded as a characterisation, not an endorsement. The floors are reviewed defaults, not calibrated on a corpus. |
| Maturity classification (`THRESHOLDS` in `src/core/maturity/classify.ts`) | growth from 25, established from 55, fewer than 4 source files is bootstrap, 30 or more is at least growth, established also needs 10 source files and 3 multi-file modules, close call within 5 points, clear margin 10 | Pinned by the maturity fixtures (`test/fixtures/maturity.ts`: the original set plus `EXTRA`). | Never evaluated on a corpus of real repositories. Use the `.guardianrc` override when the result is wrong. |

## What this does NOT show
- The sample sizes are tiny (one to five positives per detector, one near-duplicate pair), so a 1.00 has wide uncertainty and says nothing about real repositories.
- The fixtures were written by the same project that wrote the rules; independent labelling has not been done.
- `repeated-logic` has little fixture coverage beyond `test/repeated-logic.test.ts`, which was written together with the rule.
- The real-repository harness in `eval/` needs network access and was not run for this delivery. Results quoted for real repositories in the README come from earlier releases and were not reproduced here.
- Maturity classification has fixture coverage only; see "Known classification limits" in `docs/maturity.md` (Python single package, layer-like folders and tooling files score without imports, partial-index confidence).
- No Windows or macOS execution is claimed. The CI matrix in `.github/workflows/ci.yml` is configuration, not evidence.
