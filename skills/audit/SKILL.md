---
name: audit
argument-hint: "[full|codebase|docs|process|performance|tests|state|debt|threat-model|motion|seo|platform]"
description: Repo audits across codebase, docs, process, perf, tests, state, threat-model, motion, SEO, platform guidelines, and debt. Triggers "audit the codebase", "full audit", "perf/motion/seo/platform audit", "threat model", "debt ledger", "implicit state machines".
context: main
requires:
  - mcp: context7
---

# Audit

## Standalone Codex host branch

Follow the [native agent workflow](../README.md#native-agent-workflow) and [Codex documentation lookup](../README.md#documentation-lookup).

Keep source inspection read-only. Map with `rg --files`, `rg -n`, direct
import and caller searches, focused file reads, and the repo's diagnostics.
Skip TLDR. Write the final report in the main session after readers finish.

One skill, twelve modes. Ten audit modes (Codebase, Docs, Process, Performance, Tests, State, Threat-Model, Motion, SEO, Platform) read the surface **in full** (never sample), hunt with explicit categories, and ship a prioritized, executable report or plan set. **Full** runs every applicable mode and merges the reports (see Mode: Full). **Debt** reports `SHORTCUT:` markers (see Mode: Debt).

Codebase mode's structure lens should push to be **ambitious**: do not merely identify local cleanup opportunities, actively search for "code judo" moves. Every adversarial mode holds **no loyalty to the current design** — hunt defects, drift, dead ends, and abuse paths rather than confirm things work.

## Mode Router

When the operator requests a routed audit or supplies a routing preference, follow
[audit routing](references/audit-contract.md#routed-audits) before reading project
content or starting readers. Apply the same project restrictions to every external
call, including independent advice and team knowledge.

A request for everything, or one that names two or more verticals ("audit performance, code quality, and security"), routes to Full mode. The bare phrase **"audit the codebase"** routes straight to Codebase mode, whose single pass carries both lenses.

Run Debt on its own or as a quick first pass before Codebase mode.

Route codebase findings to the executor that fits. Use the `deslopper` agent
for dead code and duplication, the `implementer` agent for structural work,
and `/fix` for client performance findings.

> **Claude Code only (v2.1.154+)**: standalone Codex skips this tip and the
> Workflow command below. In Claude, run `/effort ultracode` before invoking
> this skill. Whole-repo audits are the canonical shape that benefits from dynamic workflows — phase state lives in the workflow script rather than Claude's context window, individual areas can be reviewed in parallel (up to 16 concurrent), and the run can resume from cached agent results within the session. Dynamic workflows default to a medium size guideline, aiming for fewer than 10 agents (Pro plans default to small) — it's advisory, not enforced, but a repo with more modules than that is worth raising `workflowSizeGuideline` for explicitly before the fan-out phase rather than silently exceeding the default.
>
> A ready-made example for codebase mode's structure lens ships at `references/nuclear-review.workflow.js` (installed to `~/.claude/skills/audit/references/`). It is **opt-in, not a dependency** — the mode works with no Workflow tool. Run it with `Workflow({ scriptPath: "~/.claude/skills/audit/references/nuclear-review.workflow.js" })`, or copy it into `.claude/workflows/`. It maps the repo, fans out one structural reviewer per module, audits dependencies, and synthesizes one report. Treat it as a **template** — adapt its module list, schemas, and phases to the repo at hand rather than running it verbatim.

---

## Shared Contract (Codebase, Docs, Process, Tests, State, Threat-Model, SEO, Platform, Performance, and Full modes)

**Role.** No loyalty to the current design/structure/flows. Act simultaneously as a senior staff engineer, a skeptical first-time consumer, and an adversarial reviewer. Understand deeply enough to challenge, not merely validate.

**Method.** Per area, state how it SHOULD behave, then read (or run) to confirm or refute; every expectation-vs-reality gap is a finding. Findings follow the finding contract in `references/audit-contract.md` §3 (stable IDs, CONFIRMED/PLAUSIBLE, disprove first, concrete scenario, considered & rejected). CONFIRMED requires one `file:line`; a finding located by a bare file, a glob, or an absence ("no tests") is PLAUSIBLE wherever it is reported, chat included. Performance mode tightens it: PLAUSIBLE does not exist there (see its evidence rule). Where something is sound, say so once and move on; spend effort where it isn't.

**Independent and intent passes.** Follow `references/audit-contract.md` for independent advice on the finding list and team-knowledge reconciliation. Reconcile after findings exist. A documented decision can reclassify a finding's severity, and the finding stays in the report.

**Output.** First grade the findings: write them as JSON lines to a scratch file, one per line with `id`, `status`, `location`, `issue`, `scenario` and `direction`, then run `bun "$HOME/.claude/src/scripts/grade-findings.ts" <file>`. It relabels any CONFIRMED finding with no `file:line` to PLAUSIBLE and gives the reason; the report uses its labels. To win CONFIRMED back, add the `file:line` and rerun; never relabel by hand. Performance's `measured` findings pass through unchanged. If the script is not installed, apply the same rule yourself. Then write the full report to `docs/audits/[mode]-audit-YYYY-MM-DD.md` (create the dir; leave uncommitted — the maintainer owns git). Structure top-heavy:
1. Summary table: ID | severity | area | one-line issue | file:line | CONFIRMED/PLAUSIBLE.
2. Map (system map / doc map / process state machine — per mode below).
3. Findings by hunt category, severity order. Each: stable ID (H1/M1/L1 by severity, or the mode prefix from Mode: Full), location, one-line issue, concrete scenario, status, recommended direction.
4. Design tensions: the 3-5 deepest structural issues ("the approach, not a line"), each with the alternative you'd weigh.
5. Open questions: what the artifact alone can't resolve — maintainer answers required.
6. Considered & rejected: the ledger from the finding contract. Check it before hunting.

Chat reply = exec summary only: counts by severity + top 3-5 findings + report path.

**Optional issue filing.** When the maintainer wants findings executable by agents, file each as a GitHub issue (one per finding, severity labels, CONFIRMED/PLAUSIBLE in the body, an epic for the design tensions, `question`-labeled issues for the open questions), then run parallel fix agents whose PRs cite the IDs.

## Mode: Codebase

Audit the whole codebase for structural and behavioral problems.
Read `references/codebase.md` before starting this mode.

## Mode: Docs

Audit documentation for accuracy, coverage, and usability.
Read `references/docs.md` before starting this mode.

## Mode: Process

Walk end-to-end workflows and verify their failure and retry paths.
Read `references/process.md` before starting this mode.

## Mode: Performance

Measure and rank whole-repo performance findings.
Read `references/performance.md` before starting this mode.

## Mode: Threat-Model

Map trust boundaries, assets, and abuse paths, then document mitigations.
Read `references/threat-model.md` before starting this mode.

## Mode: SEO

Audit discoverability for search and answer engines.
Read `references/seo.md` before starting this mode.

---

## Mode: Motion

Audit animation and motion, then plan selected improvements.
Read `references/motion.md` before starting this mode.

## Mode: Platform

Audit a native app against its platform guidelines.
Read `references/platform.md` before starting this mode.

## Mode: Tests

Find and verify tests that cost maintenance without guarding behavior.
Read `references/tests.md` before starting this mode.

## Mode: State

Find implicit state machines and prioritize reachable impossible states.
Read `references/state.md` before starting this mode.

---

## Mode: Full

Run the applicable audit modes and merge their reports.
Read `references/full.md` before starting this mode.

---

## Mode: Debt

Report the repository's `SHORTCUT:` markers.
Read `references/debt.md` before starting this mode.
