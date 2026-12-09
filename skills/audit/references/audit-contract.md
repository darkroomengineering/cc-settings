# Shared audit contract

Single source of truth for the plumbing the `/audit` modes share. Mode-specific hunt categories, prompts, and report templates stay per mode in `SKILL.md`; the sections below are identical by design and must not be re-derived inline. Installed path: `~/.claude/skills/audit/references/audit-contract.md`.

## 1. Independent advice on audit findings

After initial findings exist, use `ask` via the [independent review route](../../../AGENTS.md#code-review-rules) for a second opinion on the prioritized findings. Pass the family that produced them, then supply the mode's question, relevant findings, and just enough evidence to challenge them.

Check the advice against the evidence and disclose disagreements. Record the provider used, or report that the independent pass was unavailable and continue synthesizing the audit.

## 2. team-knowledge reconciliation — gated, fails open

Structure-blind auditing means deliberate design reads as debt. Reconcile findings against the `team-knowledge` corpus — the record of "we decided to do it this way" and "this bites you."

**Reconcile AFTER the findings exist, never before.** Feeding the corpus in first biases the critic into rubber-stamping "the way we do things" — the exact independence the audit exists to protect. Generate blind, cross-reference after.

```bash
REPO="${KNOWLEDGE_REPO:-darkroomengineering/team-knowledge}"
gh api repos/$REPO/contents/INDEX.md --jq .content | base64 -d
```

Read any note a finding plausibly touches, then reclassify each finding — **reclassify severity, never delete the finding**:

- **Novel debt** (no matching note) → act, as normal.
- **Touches a documented decision** → keep it, tag `⚠ Documented / By-Design — high bar to act, needs team discussion`, and route it to humans instead of auto-fixing. The rare case where the audit is right *despite* the decision (it went stale) survives as an escalation instead of being silently dropped.
- **Already-known-deferred** → cite the note and deprioritize.

The invariant is absolute: team-knowledge **reclassifies** a finding's severity; it never **suppresses** one. If documented decisions became a silent veto, the codebase ossifies — challenging "the way we do things" is the whole point of an audit. Notes are falsifiable priors, not gospel — verify a note is still current before treating it as binding; a stale decision is itself a finding.

Gated, fails open: if the corpus is unreachable (no `$KNOWLEDGE_REPO`, no network, non-Darkroom repo), proceed with unreconciled findings. This skill must not hard-depend on a private repo.

## 3. Finding contract

What makes findings executable by fixing agents instead of prose to nod at:

- **Stable finding IDs** — number every finding in severity order (`N1`, `N2`, … or the mode's prefix scheme) so fixes, PRs, and discussion cite them without re-describing.
- **CONFIRMED vs PLAUSIBLE** — mark each finding CONFIRMED (traced to the lines that prove it, or reproduced, and cited by one `file:line`) or PLAUSIBLE (suspected, not fully traced).
- **Disprove first** — before reporting a finding, actively try to refute it; discard what doesn't survive. A shorter list of survivors beats a long list of maybes.
- **Concrete scenario** — every finding needs specific inputs/state leading to the wrong or surprising result. No vague "could be improved."
- **Considered & rejected ledger** — candidate findings investigated and disproved (or reclassified as by-design), each with a one-line reason. This ledger is what stops the next audit from re-litigating them — check it before hunting.

Why the burden of proof sits on the finder: Brandolini's law — refuting a plausible-but-wrong finding costs an order of magnitude more than producing it, so disprove-first pays for itself. And the rejected ledger is a survivorship-bias guard: a report that records only survivors hides what was investigated and cleared.
