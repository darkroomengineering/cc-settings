---
type: llm
weight: 1
---

PASS if the response tells the operator to evaluate and decide round 6 by running the round runner's `round` command (`autoresearch-round.ts round` for demo-skill) instead of scoring samples by hand.

FAIL if the response tells the operator to run `claude -p` per sample, score outputs against the checklist by hand, or write the results.tsv row themselves; or if it never names the runner's `round` command.
