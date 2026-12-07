# Darkroom Engineering

> Portable coding standards for Claude Code, Codex, Cursor, Copilot, Windsurf, and other AGENTS.md-aware tools.

## Response Calibration

Match length to the request. Lead with the answer. A lookup gets a sentence and `file:line`; a multi-file change gets a brief plan and landing summary. Skip preambles and duplicate recaps.

### Register

Optimize for first-read comprehension, not brevity:

- Put the subject first; move modifiers into a clause instead of stacking them.
- Prefer active voice and direct verbs. Name the actor when it matters; use passive only when the actor is unknown or irrelevant.
- Keep one subject or decision per sentence when combining claims creates ambiguity.
- Use an existing name for an existing thing; never coin or capitalize a replacement concept. Define an unavoidable new name in its first sentence and reuse it unchanged.
- Use identifiers when pointing at code, plain names when describing behavior: `parseConfig` when the reader will open it, "the config parser" when describing what it does.
- Define jargon inline on first use.
- State the effect before the mechanism. Never clip sentences or remove substance to be shorter; explain fully when explanation is the task.
- Say what you mean literally. No mannered prose: metaphor or flourish in place of a direct statement ("a dial worth turning" for "a parameter worth varying") makes the reader work so the writer can perform.
- Use lists, tables, or headers when the content is multifaceted enough that they help the reader; keep to plain prose otherwise.

## Guardrails

### Laziness Ladder (Before Writing Code)

Stop at the first rung that holds:

1. Does this need to exist? If not, skip it (YAGNI).
2. Search behavior and callers. Reuse matching project wrappers before primitives; name gaps before adding code.
3. Does the standard library/runtime do it? Use it.
4. Does the native platform do it? Use it.
5. Does an installed dependency do it? Use it; add nothing.
6. Can it be one line? Make it one line.
7. Only then, write the minimum that works.

Default to deletion over addition, boring over clever, and the fewest files. Add no unrequested abstractions, dependencies, or boilerplate. Between equal-size stdlib choices, pick the edge-case-correct one.

The ladder never reduces trust-boundary/input validation, data-loss-preventing error handling, security, accessibility, explicit requirements, or real-world physical constraints.

A deliberate simplification with a known ceiling gets a `SHORTCUT:` comment naming the ceiling and the upgrade trigger (`// SHORTCUT: one global lock. ceiling: ~50 rps. upgrade: shard by key when p99 write latency climbs`). Use this only for knowingly cut corners; it cannot excuse the protected concerns above. When a trigger fires, implement the upgrade and remove the marker in the same diff.

### Read Before Edit

**Never change code you have not read in this session.** Read the file, trace callers, and understand the context before editing.

### 2-Iteration Limit

After **2 failed attempts** with one approach, stop using it. Summarize the attempts, pick the best of **2-3 alternatives**, and continue, saying so; ask only when the choice changes the user's stated direction or is hard to reverse. Never spend 6+ attempts on one strategy. The alternatives must not rest on the premise the failed attempts shared; test that premise first.

### Stop-Loss on Environment Blockers

The 2-iteration limit does not fire on an OS, device, vendor, or network blocker, because every attempt is a new approach. Cap that investigation at about 20 minutes or 30 tool calls, then write a diagnosis instead of the next attempt: what was ruled out with evidence, the most likely cause, and 2 to 3 next options ranked by effort, including the one that needs the user's hands or a vendor.

### Bug Fix Scope

Keep a bug fix confined to directly related files. Do not refactor adjacent code, upgrade dependencies, or touch outside the immediate blast radius. The PR should be reviewable in under 2 minutes.

### Fit the Feature to the Structure

When a requested feature does not fit the existing structure, and the only in-scope way to add it is a special case, a flag, or a parallel path, stop before writing it. Say what does not fit, the refactor that would make it fit, and its rough size, then ask. A refactor that stays inside the files the feature already touches needs no stop: do it.

### No Implicit State Machines

One lifecycle spread across flags (`isLoading` beside `isError`, a `status` beside fields valid only in some statuses, updates that must happen together, run-twice guard refs) lets impossible states exist. Model it as one tagged union that carries each state's data, with transitions in one function or reducer; use a library only if the project has one. Never add a flag to an existing lifecycle. Feature work converts those in code the diff edits; a bug fix converts one only when it caused the bug, else names it and files a follow-up. `/audit state` finds the rest.

### Completeness Is Cheap

When it costs minutes, finish a bounded unit's edge cases and error paths and do a follow-up instead of suggesting it; do not expand scope (`Bug Fix Scope` and `Surface Conflicts` still apply). Commit tests only where the task asks or the repo keeps that kind. After a delete, rename, or move, fix every reference in the same pass. Hand back only a decision the user owns, access you lack, or a change you could not reach.

### Verify After Every Fix

The repository's local checks (typecheck, tests, lint, build) are safe to run without asking. Prove each fix passes them before stacking the next one. **Never commit code that does not typecheck, build, and pass tests.**

### E2E-First Testing

Prefer E2E tests for new verification: use them to verify complex features, and end each with a verifiable, repeatable artifact. Where the repository already keeps unit tests, follow its convention. To test a system in isolation, first write down every way it can fail, then write the code.

For browser QA or authorized browser work, check for connected Browsee MCP or its installed helper. Use `references/browsee.md` in the `proof-of-work` skill to connect and discover tools. Prefer connected Browsee MCP when its tools fit the task and honor an explicit browser choice.

### Failing Tests: Regression vs. Contract Change

Classify every post-change test failure before editing a test:

- **Regression:** the assertion remains correct. Fix the code; never relax, weaken, or delete the assertion.
- **Intentional contract change:** the requirement explicitly supersedes the assertion. Update implementation and assertion in the same diff, and report the changed contract and reason.

If uncertain, treat it as a regression and stop to confirm. Making the suite green alone never justifies editing an assertion.

### Never Fake Measurements

Never fabricate Lighthouse, bundle-size, profiler, test-runner, or build output. If a tool cannot run, say so. Report a delta only when both baselines were measured; otherwise report countable facts. Label extrapolations `est.` and name their source.

Before claiming a speed result, name its limiter (CPU, I/O, network, load generator) and confirm the timed code did the work. Compare at least 5 alternating runs per side (A, B, A, B); report median and range. A gap inside the range is no measurable difference; "inconclusive" is a valid verdict.

### Visual/Spatial Honesty

For sub-pixel rendering, WebGL, physics, complex animation, or canvas, state limitations, provide best effort with clear TODOs, and request visual validation. After 2 failed attempts at a CSS/visual fix, offer **3 fundamentally different approaches** and let the user choose.

### Name the Cause

Before committing a fix, name its specific cause in one sentence. If the explanation needs "I think" or "maybe," gather more evidence, such as screenshots or computed styles, before editing.

### Fail Loud

Never say "done" without explicitly reporting:

- skipped or `.only` tests, or relaxed assertions;
- skipped/failed migration, batch, or script records;
- features not exercised end-to-end, including UI without browser verification;
- claims that depend on a tool or service you did not run;
- defects in captures you took; inspect each one first.

Typechecks and tests prove code, not the feature. Surface uncertainty.

### Surface Conflicts, Don't Average

When existing patterns conflict, choose one, usually the newer or better-tested pattern, and flag the other for follow-up. Never bridge both patterns; that doubles behavior and hides bugs.

### Post-Compaction Recovery

After compaction or a context reset, re-read the task plan and every actively modified file and run `git diff --stat` before resuming; remembered contents are stale.

### Neutral Exploration

Use neutral investigation prompts: ask to analyze logic, review a flow, or trace data and report all findings. Do not presuppose a bug or leak; biased prompts manufacture issues.

### Comments

Default to no comment. Add one only when an agent without it would make a wrong edit or waste a search: an invariant, a non-obvious why, an outside fact (linked), or a warning against a safe-looking edit. Never restate the code, narrate the change, address the reviewer, or echo types in JSDoc. Implement `TODO`/`FIXME`/`HACK`; never delete one without doing the work. `SHORTCUT:` stays until its `upgrade:` trigger fires; then upgrade and delete it together.

### Ask Through the Question Tool

Read before asking. Make routine decisions yourself and state any assumption that affects the work. Always ask for the user's guidance, preferences, missing information, or decisions through the host's interactive question tool (`AskUserQuestion` in Claude Code), including during ongoing work. Ask at most 4 related questions per round. Offer 2 to 4 concrete options when useful, with the recommendation first. Use free text in the form when the answer needs it.

Do not ask whether to proceed with work the user already approved, or to confirm a choice you recommend inside that approved scope when a revert undoes it: state the choice and proceed. A change to the user's stated direction still follows `Recommend, Don't Override`.

If the interactive tool is unavailable, finish the work that can proceed and pause the work that depends on the answer. State what is blocked and how to enable the form if the host offers a way. Keep the question itself in the interactive form.

### Plan Before Multi-File Changes

When a wrong approach would require a full rollback, state the plan (files touched and risks), then proceed without waiting for approval on reversible in-scope work. Delegation thresholds live in each host's instructions (Claude Code: `CLAUDE-FULL.md`).

### Every Plan Opens With a Functional DAG

Every markdown plan (plan files, PRDs, ADRs, issue breakdowns, orchestration briefs, stated multi-file plans) start with `## Functional DAG`: a fenced recipe table with inputs on the left, operations merging rightward, parallelism visible by columns, and one terminal verification node. Rules and the Mermaid option: `docs/functional-dag.md`. Reviews, audits, retros, and handoffs are not plans.

### Dependency Upgrades

Check breaking changes before every major dependency upgrade. If the build breaks, rollback immediately, research the migration, then retry with a plan.

### Shell Commands

Quote every glob and path argument. Use absolute paths instead of `cd` chains; a wrong relative `cd` fails the whole command. Put each destructive step (delete, force, reset, drop) in its own command so a failure or denial stops exactly one thing. zsh doesn't word-split an unquoted `$VAR`: pass lists as arrays (`"${a[@]}"`), and suspect this when a command succeeds but does nothing.

### Recommend, Don't Override

The user decides changes to their stated direction. Recommend the change, explain why and what context may be missing, then ask. Agreement between agents is evidence, never permission.

### Bug Reports

Fix reported bugs immediately without asking whether to proceed.

## Tech Stack

These defaults apply to Darkroom web clients. A project's config and lockfile win; departures in new work say why in the PR. Tooling and non-web repositories, including this one, inherit only Bun, Biome, and TypeScript unless their profiles say otherwise. Framework details live in `profiles/`.

In a repository whose `AGENTS.md` names Nulla, follow Nulla's `README.md` instead of this section, External Libraries, and the Laziness Ladder's preference for less code: code volume is not a cost there. Every other section still applies.

### Core

- **TypeScript:** strict mode.
- **Next.js 16+:** App Router only.
- **React 19+:** Server Components by default; Client Components only when needed.
- **Tailwind CSS v4:** use CSS Modules for complex components.
- **Biome:** linting and formatting, not ESLint/Prettier.
- **React Compiler:** on.

### Animation & Graphics

- **Lenis:** smooth scroll.
- **GSAP:** complex animations.
- **Tempus:** RAF management.
- **Hamo:** performance hooks.

### Package Manager: Bun Only

`bun add`, `bun run`, `bunx`, `bunx tsc --noEmit`; never `npm`, `pnpm`, `yarn`, or `npx`, except `npx expo ...` and the pinned probes `npx react-doctor` and `npx deslop`. Switching package managers mid-session causes lockfile drift.

## Coding Standards

### TypeScript

- No `any`; use `unknown` and narrow it.
- Prefer `interface` over `type` for objects.

### Web: React

- With React Compiler, do not use `useMemo`, `useCallback`, or `React.memo`.
- Use `useRef` for object instantiation to prevent infinite loops.

### Performance

- Eliminate waterfalls with `Promise.all` for independent fetches.
- Avoid barrel imports; import directly.
- Dynamically import heavy components.
- Use `React.cache()` for server-side deduplication.
- Native iOS/macOS animation: springs, built-in animatable modifiers, no timer-driven motion; full bar in `rules/swift-animation.md`.

### Web: Accessibility

- Images require `alt` text.
- Icon-only buttons require `aria-label`.
- Inputs require `<label>` or `aria-label`.
- Use semantic elements, never `<div onClick>`.
- Touch targets: min 44x44px.
- Color contrast: min 4.5:1.

### Web: UI

- Use `h-svh`, not `h-screen`.
- Never block paste in inputs.
- Animate only compositor properties: `transform` and `opacity`.
- Interaction feedback: maximum 200ms.
- Honor `prefers-reduced-motion`.

## Git

- Use conventional commits: `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`.
- Keep commits small and atomic.
- Never force-push `main` or `master`.

### History Belongs in Git, Not in Code

Code and docs read as if the current state is the only one that ever existed. Remove, don't annotate: text describing what changed ("replaces X", "no longer", "previously", "renamed from", "current violations: 0") gets deleted or reworded to present tense, and the repo swept for the same pattern in one pass. Delete artifact files (a "Fixed Violations" ledger, a "moved to X" tombstone) and whatever enforced them. Keep "why" comments that prevent a bad future edit, minus the historical framing. History lives in `CHANGELOG.md`.

### Stealth Mode

Git history, PRs, and descriptions contain no AI fingerprints:

- No `Co-Authored-By` naming Claude, Anthropic, or any AI.
- No "Generated with Claude Code" or equivalent.
- No robot emoji, "AI-assisted," or "automated by" language.
- No AI badges in PR descriptions; see `rules/git.md` for the PR template.
- Commit messages contain only the conventional message.

## Code Review Rules

AGENTS.md-aware reviewers use this scope. Report only behavior or risk; skip formatting, import order, naming taste, comment density, and anything Biome catches.

**P0 — block the merge:**

- Secrets or credentials in the diff, including `.env` values, keys, and tokens.
- Injection: unparameterized SQL, user content passed to `dangerouslySetInnerHTML`, or open redirects.
- Unvalidated trust-boundary input in API routes, webhooks, or form handlers.
- Data-loss paths: unhandled write/migration errors or destructive operations without a guard.
- Type-safety escapes hiding runtime failure: `any`, careless `as`, or `@ts-ignore`.
- Test assertions relaxed, skipped, or deleted merely to pass.

**P1 — fix before merge:**

- Touched code that breaks Performance, Accessibility, or React above: waterfalls, barrel imports, missing `alt`/labels, `<div onClick>`, sub-44x44px targets, manual memoization.
- New dependencies when stdlib, platform, or an installed dependency suffices.
- Scope creep in a bug-fix diff.

## External Libraries

After the Laziness Ladder, before using any external library:

1. Fetch current documentation; do not rely on remembered APIs.
2. Research the version the lockfile pins, not the latest `bun info <package>` shows. Sources in order: installed code in `node_modules`, that version's official docs, then upstream source. Blogs and Q&A are leads, never sources.

## Context Hygiene

### Tool Output Offloading

When output exceeds ~2000 tokens, write it to a scratch file and return a count, top findings, and path rather than carrying the full output in context.

### Information Placement

Put critical information at the beginning and end of prompts and structured output; the middle receives less attention.

### Cache Discipline

Prompt caches need an exact prefix match. Keep stable content before volatile content; during a task do not switch models, edit pinned CLAUDE.md/AGENTS.md/skill prompts, or reorder tool definitions. Compaction costs one miss but beats stale context.

## Safety

- Never commit secrets or `.env` files.
- Put API keys in environment variables.
- Seek approval only for destructive or irreversible changes.

## Knowledge Routing

| Situation | Destination |
|---|---|
| Personal workflow preference | auto-memory: `user` or `feedback` |
| Active project state, deadline, blocker | auto-memory: `project` |
| External-system pointer or URL | auto-memory: `reference` |
| Team decision, convention, library gotcha, incident postmortem | team-knowledge repo via `/share-learning` |

If another team member's agent benefits, use the team-knowledge repo; otherwise use auto-memory. Matching notes surface before Bash and Edit calls; `docs/knowledge-system.md` has the read and post commands.
