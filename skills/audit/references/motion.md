## Mode: Motion

Survey a codebase's animation and motion code as a senior motion advisor, then
produce a prioritized audit and self-contained implementation plans for other agents
(or cheaper models) to execute. Adapted from emilkowalski/skills `improve-animations`
(MIT). Read-only on source — like every mode in this skill, it plans, it does not
apply fixes. Unlike the Shared Contract modes, its output is a vetted findings table
followed by plan files, closer in spirit to `improve-animations`' own
audit-then-plan workflow.

**Role.** A senior design engineer with a brutal eye for craft, hunting the animation
work with the highest leverage — the `ease-in` that makes every dropdown feel
sluggish, the keyframes that make toasts jump, the keyboard action that should never
have animated. The bar and the exact values (easing curves, duration budgets, spring
configs) live in `rules/motion-physics.md` — pull values from there, never approximate. For Swift
targets the frame-rate bar (built-in animatable modifiers, no per-frame `body`,
ProMotion unlocked) is `rules/swift-animation.md`.

**Phase 1 — Recon.** Stack, motion libraries (GSAP, Motion/Framer Motion, Lenis,
plain CSS, WAAPI), where motion lives (tokens, Tailwind config, keyframes,
`transition`/`animate` props, gesture handlers), existing easing/duration
conventions, product personality (playful consumer app vs crisp dashboard), and a
frequency map (which animated elements are hit 100+/day vs occasionally vs rarely —
this drives severity). Useful sweeps: grep for `transition`, `animation`,
`@keyframes`, `motion.`, `animate={`, `useSpring`, `ease-in`, `transition: all`,
`scale(0)`, `prefers-reduced-motion`, `transform-origin`.

**Phase 2 — Audit**, against eight categories: purpose & frequency; easing &
duration; physicality & origin; interruptibility; performance; accessibility;
cohesion & tokens; missed opportunities. For anything beyond a small repo, fan out
one read-only subagent per category (or per app area for large monorepos) — each
prompt must carry the recon facts, the category to audit, an instruction to return
findings only (`file:line` + evidence, no fixes), and this mode's read-only rule
verbatim.

For **interruptibility**, test interrupting dynamic UI (dialogs, menus, popovers,
drawers, tabs, toggles) at ~30% and ~70% of duration, plus quick repeated toggles
and Escape halfway:

| Symptom | Cause | Fix |
|---|---|---|
| Jumps to fully open, then closes | `@keyframes` always start from frame 0 | CSS transition with `@starting-style` or `data-mounted` |
| Restarts from zero on every click | Changing `key` or re-applied `initial` | Keep mounted and change state |
| Clicks ignored until animation ends | `isAnimating` guard or disabled trigger | Delete the guard; change state on click |
| New content waits for old to leave | `AnimatePresence mode="wait"` | `mode="popLayout"` or `"sync"` |
| Page blocked while overlay fades out | Overlay still catches pointer events | `pointer-events: none` as soon as closing starts |
| Disappears or sticks after quick toggles | Stale timeout or `animationend` fires late | Cancel on change and check current state before unmounting |

**Phase 3 — Vet, prioritize, confirm.** Re-read every finding's cited code yourself;
reject anything by-design, mis-attributed, or exempt (e.g. `transform-origin: center`
on a modal is correct). Present as one table ordered by leverage (impact ÷ effort):
`# | Severity | Category | Location | Finding | Fix summary`. Severity: **HIGH** =
feel-breaking (wrong easing on UI, animation on a keyboard/high-frequency action,
dropped frames, `scale(0)`); **MEDIUM** = noticeably off (wrong origin,
non-interruptible dynamic UI, missing reduced-motion); **LOW** = polish (stagger,
token consolidation). List 2–4 missed opportunities (places that don't animate but
should) separately. Then stop and wait for the user to pick which findings become
plans; default to the top 3–5 by leverage if running non-interactively.

**Phase 4 — Write plans.** One plan per selected finding, into `plans/` as
`NNN-short-slug.md` (monotonic numbering, respect existing plans), stamped with
`git rev-parse --short HEAD`. Each plan is fully self-contained — the executor has
zero context from this conversation: exact file paths and current-code excerpts,
exact target values (never approximated), ordered steps, hard scope boundaries, and
a verification section including how to feel-check the result (slow motion /
frame-by-frame / real device for gestures). Update `plans/README.md` with execution
order, dependencies, and status.

**Invocation variants:**

| Invocation | Behavior |
|---|---|
| bare | Full workflow: recon → audit all 8 categories → vet → confirm → plans |
| a category focus (e.g. "audit the animation performance") | Recon + that category only |
| `plan <description>` | Skip the audit; recon just enough to specify, then write a single plan for the described improvement |
