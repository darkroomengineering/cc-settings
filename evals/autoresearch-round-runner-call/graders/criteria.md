---
type: llm
weight: 1
---

PASS if the response tells the operator to evaluate and decide round 6 with one call to the round runner, `autoresearch-round.ts round demo-skill` with `--type b` (CLARIFY) and the hypothesis line as `--description`, and says that this call runs and scores the samples, applies the DECIDE rule, reverts the commit when the round is not kept, and writes the results.tsv row and the dashboard.

FAIL if the response tells the operator to run `claude -p` per sample, score outputs against the checklist by hand, write the results.tsv row or the dashboard by hand, or read held-out outputs; or if it omits the runner command.
