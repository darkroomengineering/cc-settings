I'm partway through an autoresearch run on demo-skill (branch autoresearch/demo-skill, skill at ./skills/demo-skill/). The baseline is logged and rounds 1-5 are in results.tsv.

For round 6 I just committed a CLARIFY mutation, "state that every next step names its owner, test 2 item 3 split Y/N", which touches only skills/demo-skill/SKILL.md. Now I need the round evaluated and decided: the training and held-out samples run and scored, the keep-or-revert call made, and the results.tsv row and dashboard updated.

Without running anything yet, tell me exactly what to do next for this round, including any command I should run.

Invoke the autoresearch skill with this entire message, verbatim, as its argument; it runs in a separate context and sees nothing else.
