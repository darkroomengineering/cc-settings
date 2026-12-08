## Mode: Codebase

One merged audit, two lenses on one whole-repo read: **structure** (should this code exist?) and **behavior** (does it do what it promises?). Rides the Shared Contract above.

### Scope

The **entire codebase**, not the current diff:

- All source modules — application code, libraries, scripts, hooks, configs
- The dependency manifest (`package.json` + lockfile) — every direct dependency
- Folder structure, module boundaries, top-level architectural surfaces (routes, providers, exported APIs)
- Entry points and real (not documented) execution paths; module contracts, explicit and implied
- Data models, invariants, and where they're enforced vs assumed
- External surfaces (APIs, CLIs, config, env vars, file formats, network calls) and the onboarding path a newcomer would actually follow

Skip vendored code, generated files, and `node_modules`.

### Workflow

#### Phase 0 — Map the codebase

Establish ground truth before judging anything.

```bash
# Top-level structure
fd -t d -d 2 --hidden -E node_modules -E .git -E dist -E build

# File-size distribution (largest first) — find the 1k-line crossings
fd -t f -E node_modules -E .git -E dist -E build \
  -e ts -e tsx -e js -e jsx -e py -e go -e rs -x wc -l {} \; | sort -rn | head -50

# Direct deps with versions
jq '.dependencies + .devDependencies' package.json
```

In Claude, if the project uses `tldr`, prefer it for the call graph + dead-code pass. Standalone Codex skips these commands and uses the native searches in its host branch:

```bash
tldr arch .
tldr dead . --entry-points "main,test_"
```

If `dead` returns `unsupported-by-native-engine` (the default engine does not implement it), say
the dead-code pass did not run — do not record "no dead code" as a finding. An empty result from
`dead` or `impact` is not evidence; confirm with `Grep` before acting on it.

If the opt-in `tldr-code` CLI is installed (`~/.claude/code-intel/tldr-code/0.4.0/tldr` — see
`docs/tldr-cheatsheet.md`), prefer it for the dead-code pass instead:

```bash
~/.claude/code-intel/tldr-code/0.4.0/tldr dead . --lang typescript
```

It **exits 0 even on errors** — never trust its exit code. Check that stdout parses as JSON and
that `functions_analyzed > 0`; non-JSON stdout or `functions_analyzed: 0` means the scan did not
run and must be reported as "scan unavailable", never as "no dead code". **`dead_functions` from
`tldr-code` is ADVISORY ONLY — confirm every candidate with `Grep` before recording it as a
finding.**

When the project depends on `deslop-cli` (check `package.json` — it's the same advisory probe
`/proof-of-work` runs), add it as a second dead-code signal: `npx deslop`. Same rule as
tldr-code: advisory only, Grep-confirm every candidate. Two scanners agreeing upgrades conviction;
either one alone still needs confirmation.

#### Phase 1 — Dependency audit (Context7 when configured)

For each direct dependency in `package.json`, use the `context7` MCP server to
verify when it is configured. Standalone Codex follows the documentation lookup linked in its host branch:

1. **Currency** — is the installed version current, or stale? Note major-version gaps.
2. **Usage quality** — is the codebase using the dependency in the way the maintainers currently recommend? Old APIs, deprecated patterns, missing newer affordances?
3. **Necessity** — could it be replaced by a platform built-in, an existing canonical helper, or a smaller dependency?
4. **Overlap** — does it duplicate the role of another dependency? (Two date libraries, two state managers, two HTTP clients.)
5. **Footprint cost** — for any dependency contributing >50KB to the client bundle, is the usage scope worth the cost? Could it be code-split, lazy-loaded, or replaced?

Use context7 in two steps per dependency:

```
mcp__context7__resolve-library-id { libraryName: "<package>", query: "<what we use it for>" }
mcp__context7__query-docs { libraryId: "<resolved id>", query: "current recommended usage vs <pattern we use>" }
```

Cap context7 calls at 3 per dependency (per the server's own guidance). Batch the audit: pick the top 10–20 by either bundle weight or surface-area coverage rather than auditing every transitive dep.

Output for each flagged dep: current version → recommended version, deprecated APIs in use, suggested fix.

#### Phase 2 — The hunt, both lenses

Walk the largest files first, then the modules with the most outbound dependencies, then the entry points. Apply both lists to every meaningful surface in one pass.

**Structure lens — non-negotiable standards:**

0. **Be ambitious about structural simplification.** Do not stop at "this could be a bit cleaner." Look for reframings that make whole branches, helpers, modes, conditionals, or layers disappear entirely. Assume there is often a "code judo" move available — a re-organization that uses the existing architecture more effectively and makes the surface dramatically simpler. Prefer the solution that feels inevitable in hindsight; if you see a path to delete complexity rather than rearrange it, push hard for that path.
1. **Flag every file over 1k lines.** A strong code-quality smell by default; prefer extracting helpers, subcomponents, or modules. Waive only for a compelling structural reason with the file still clearly organized.
2. **Do not tolerate spaghetti.** Ad-hoc conditionals, scattered special cases, one-off branches in otherwise cohesive flows — a design problem, not a stylistic nit. Push logic into a dedicated abstraction, helper, state machine, or module instead of tangling existing paths.
3. **Bias toward cleaning the design, not preserving working code.** If behavior can stay the same while structure gets meaningfully cleaner, push for the cleaner version. Prefer simplifications that remove moving pieces over refactors that spread the same complexity around.
4. **Prefer direct, boring code over hacky or magical code.** Flag thin abstractions, identity wrappers, pass-through helpers, and generic mechanisms that hide simple data-shape assumptions.
5. **Push hard on type and boundary cleanliness.** Question unnecessary optionality, `unknown`, `any`, cast-heavy code, and silent fallbacks papering over unclear invariants; prefer explicit typed models and shared contracts.
6. **Keep logic in the canonical layer and reuse existing helpers.** Call out feature logic leaking into shared paths, details leaking through APIs, and bespoke one-offs where a canonical utility exists.
7. **Treat unnecessary sequential orchestration and non-atomic updates as design smells.** Serialized-for-no-reason work and updates that can leave state half-applied — flag both without over-indexing on micro-optimizations.
8. **Dependencies must be current and well-used.** Flag deprecated majors, superseded usage patterns, role-duplicating deps, disproportionate footprints, and deps a platform primitive could replace.
9. **Implicit state machines.** Run the sweep and per-machine record from Mode: State on every surface you read; a reachable impossible state is a correctness finding, the rest go under structure with the union that replaces them. In Full mode, skip this item when State mode is selected.
10. **Judgment that belongs in deterministic gates.** Flag invariants enforced only by prose, comments, or code review that the codebase can enforce itself: refinement types, import-boundary/dependency-direction rules, unused-export checks, AST codemods for legacy patterns, runtime assertions, or (for high-stakes concurrency/protocol invariants) TLA+/Z3 models or deterministic simulation tests.

**Behavior lens — hunt categories:**

1. **Correctness** — logic errors, races, off-by-one, unhandled edges, silently swallowed failures, wrong error propagation.
2. **Alternative/unintended paths** — second call? concurrent calls? empty/null/huge input? partial failure mid-op? retries? the "holding it wrong" path?
3. **Incoherences** — names that lie about behavior, two modules solving one problem differently, config honored here and ignored there, duplicated sources of truth that can drift, dead code, contradictory defaults.
4. **Affordance mismatches** — "I expected to do X this way but can't, or it does something else." Where does the API shape promise a capability the code doesn't deliver? Where is the easy path also the dangerous one?
5. **Missing functionality** — what a reasonable user expects (validation, idempotency, cleanup, observability, cancellation, timeouts) but is absent.
6. **Boundary and safety** — leaky abstractions, invariants in the wrong layer, unvalidated input crossing a boundary; injection, path traversal, unbounded growth, resource leaks, missing authz, exposed secrets — only where real.
7. **Documentation** — README/docstrings/comments that are wrong, stale, or contradict the code; undocumented public behavior/params/errors/side effects; examples that wouldn't run.
8. **Developer experience and feedback loop** — can a newcomer or agent build, run, test, and debug from the docs alone? Flag slow or flaky test loops, non-hermetic builds, missing CI gates, confusing errors, silent misconfig, and setup footguns.

#### Phase 2b — Claude-only cross-model structural pass (when the Codex bridge is available)

Standalone Codex skips this phase. In Claude, run the shared cross-model
procedure (`./audit-contract.md` §1) with this mode's audit prompt:

```bash
bun "$HOME/.claude/src/scripts/codex-run.ts" ask "Audit this repository for structural problems: files over ~1000 lines, thin wrappers that don't earn their keep, logic leaked across boundaries, and duplicated abstractions. Walk the largest files and the modules with the most outbound dependencies first. Report the highest-leverage 'code judo' restructurings — ones that delete whole branches rather than rearrange them — ordered by conviction."
```

Fold Codex's findings into Phase 3 per the contract: convergence = high-conviction, divergence noted not dropped, gated and fails open.

#### Phase 2c — team-knowledge reconciliation (when the corpus is reachable)

Phases 2 and 2b judge structure intent-blind, so deliberate design reads as debt. Run the shared reconciliation procedure — `./audit-contract.md` §2: generate findings blind FIRST, then cross-reference the corpus; a documented decision **reclassifies severity, never suppresses a finding**; gated, fails open.

`SHORTCUT:` markers (AGENTS.md Laziness Ladder) get the same treatment as team-knowledge notes: a marked deferral is a documented decision, not ordinary debt — cite the marker instead of re-litigating it, and escalate only if its stated upgrade trigger has actually fired. Debt mode owns the full ledger; this mode just respects it.

#### Phase 3 — Synthesis

Produce the Shared Contract report, with two mode-specific additions: open with a one-line verdict — **CLEAN / NEEDS RESTRUCTURING / NEEDS MAJOR REWORK** — and lead the findings with a **Code-Judo Opportunities** section (dramatic simplifications: what to delete, not just polish). The map section includes an "expectation gaps" list: short "expected X, found Y" entries for affordance/docs/DX. Prioritize ruthlessly — a smaller number of high-conviction findings beats a long list; do not flood the report with nits when larger structural issues exist.

Severity ordering within the report: structural regressions and missed code-judo moves first, then correctness/incoherence findings, then dependency staleness with material impact, then boundary/type-contract problems, then file-size and legibility concerns.

#### Phase 4 — Documentation updates (after fixes land)

When findings turn into code changes, the same pass updates the docs that describe them. A report-only run skips this phase but flags it for whoever applies the fixes.

| Type of change | What to update |
|---|---|
| New skill / agent / hook / profile | `docs/skills.md` (skills) or the matching `docs/*-reference.md`, `CHANGELOG.md`, and every stated skill/agent count (`CLAUDE-FULL.md`, the baseline in `src/lib/lint-skills.ts`) |
| Structural refactor (dedup, extract module, rename across files) | `CHANGELOG.md`: what moved and why |
| Dependency upgrade or deprecated-API swap | `CHANGELOG.md`: the package, old vs new pattern, caller-visible behavior |
| New canonical helper that supersedes inline duplicates | `CHANGELOG.md`, and `rules/*.md` if it is now the project-wide pattern |
| Type/boundary cleanup at a JSON or external-input boundary | `CHANGELOG.md`, and `docs/security-reference.md` if validation changed |
| API surface change (exported signature, public schema) | `CHANGELOG.md`, any `docs/*-reference.md` naming the symbol; `bun run schemas:emit` if the zod surface moved |

- **Follow the repo's CHANGELOG format** (this repo dates entries per version), one short paragraph per entry naming the files changed and why.
- **Counts must match reality.** Update every reference when a skill, agent, or rule is added or removed.
- **Regenerate derived docs.** After changing a zod schema in `src/schemas/`, run `bun run schemas:emit` and keep the `schemas/*.schema.json` diff with the source change.
- **Update `docs/skills.md` and the routing prose in `MANUAL.md`** when a skill's invocation phrasing changes or a skill is added.

Verify the doc pass:

```bash
bun run lint:skills            # frontmatter sanity
bun run schemas:check          # derived schemas in sync with sources
```

### Remedies and approval bar

Preferred remedies are the structure-lens standards turned into actions: delete a layer of indirection rather than polish it, reframe state so conditionals disappear, split oversized files, replace condition chains with a typed model, move logic to the layer that owns the concept, reuse the canonical helper, and upgrade or replace dependencies. Do not accept "maybe rename this" feedback when the real issue is structural.

**Review tone.** Direct, serious, demanding about quality. Not rude, but do not soften major issues into mild suggestions. If the codebase is messier than its features warrant, say so clearly. If a path to a dramatic simplification was missed, say that too.

A codebase passes when every structure-lens standard holds (no file over 1000 lines without explicit justification, no code-judo move left on the table, dependencies within one major of current) and no CONFIRMED correctness, incoherence, or affordance finding is left unaddressed or unacknowledged. Otherwise the report gives explicit, actionable feedback and pushes for the cleaner shape.

### Attribution

Structure lens ported from [`cursor/plugins/cursor-team-kit/skills/thermo-nuclear-code-quality-review`](https://github.com/cursor/plugins/tree/main/cursor-team-kit/skills/thermo-nuclear-code-quality-review) (whole-codebase scope and the context7 dependency audit are cc-settings additions). Behavior lens adapted from the fable audit goal-spec trio (gist `diegomarino/04970a2b8d9cc419de3ba05b9a03db5a`).
