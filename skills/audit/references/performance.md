## Mode: Performance

Whole-repo performance audit with one governing rule: **a finding does not exist until a number confirms it.** Rides the Shared Contract's report shape, with the evidence rule below overriding its CONFIRMED/PLAUSIBLE split — this mode has no PLAUSIBLE tier.

**Role.** A performance engineer who does not believe anything until it's measured; a user on a mid-range phone on 4G; a CI bot billing by the build-minute.

### Evidence rule (the mode's spine)

- **Empirical only.** Source reading generates *hypotheses*, never findings. A hypothesis becomes a finding only when a measurement confirms it — a profile, a benchmark, a timed curl, analyzer output, a Lighthouse run.
- **Every finding ships its number and the command that produced it**, so any reader can re-run it. The collected commands double as the regression harness for whoever applies fixes.
- **Unmeasurable hypotheses** (the surface can't be exercised, the tool isn't available) go to an explicit **Unmeasured candidates** appendix: ungraded, uncounted, absent from the summary table. They are leads for a future audit, not findings.
- **Nothing runnable at all** (can't build, can't serve, no bench entry points)? Stop. Report "not measurable" with the list of what would need to exist to measure — never degrade into a speculative report.
- **No invented numbers, no estimated savings.** A fix's benefit is measured after it lands by re-running the logged command — never predicted in the report (AGENTS.md "no savings against a run that never happened").

**Playbook and harnesses.** `./performance-playbook.md` is the measured fix ladder for mobile and slow-connection load (images, unused client code, inline CSS, per-route CSS chunking, font subsetting with `unicode-range`, platform elements over client widgets, WebGL gated on the renderer string) with the artifacts to discard first and the traps met on the way. `./net-capture.mjs` records a cold load under emulated Slow 3G / 3G with 4x CPU (requests, bytes by type, TTFB/FCP/LCP/load); `./bundle-attribution.py` attributes a route's shipped JS to packages and app directories from source maps. Both are the Phase 1 commands for a web app; copy them into the repo's audit folder so the numbers stay reproducible there.

**Measurement hygiene.** Run each side at least 5 times for a speed comparison, alternating sides (A, B, A, B). Report the median and range for each side. Use production builds, label cold and warm runs, compare on the same machine, and record the exact command next to each result. Treat a gap inside the run-to-run range as no measurable difference. Before reporting a measurement, answer these three questions from a run.

1. **What limits it?** Name the limiter (CPU on one core, I/O wait, network, the load generator itself) from a profiled run you do not report. A number with no named limiter is inconclusive.
2. **Does it break a limit?** Check bytes per second against disk and network bandwidth, and the time saved against the time the changed piece took (removing 10% of a run can make it at most ~11% faster). A result past a limit measured a cache, a no-op, or a bug.
3. **Did the work happen?** Confirm the timed region did the work and produced correct output: requests reached the server, rows were written, promises were awaited, errors were counted. Fast rejections and discarded lazy results produce numbers for work that never ran.

### Phase 0 — What's runnable

Detect the repo's shape and build the measurement plan before measuring anything:

- **Web app** — can you `next build && next start` (or the framework's equivalent)? Which routes matter most (traffic order if analytics are known, else: home, top nav destinations, heaviest template)? Does it serve its own font files (`public/`, `next/font/local`, `@font-face`)? Then fonts are a surface in the plan, even when every other number looks fine.
- **Server/API** — can you start it locally and hit endpoints? Is there query logging to count round-trips?
- **CLI/library** — what are the entry points worth timing? (Startup, the hot command, the public API's hot function.)
- **The build itself** — always measurable: full build wall-time, test-suite wall-time, CI duration from recent run logs.
The plan lists each surface, the measurement command, and the budget or leverage anchor it will be graded against. Surfaces the repo doesn't have (no client? no client-runtime section) are marked not-applicable, not skipped silently.

### Phase 1 — Baseline measurements

One pass per applicable surface; every number goes into the Measurement Log.

1. **Client runtime** — run Lighthouse (3 mobile + 3 desktop runs, averaged) against the production build, per key route. Collect LCP, INP (or TBT as lab proxy), CLS, plus long-task totals from the traces.
2. **Bundle & build** — the framework's build output for per-route first-load JS; a bundle analyzer pass for composition (which deps dominate); build wall-time via `hyperfine 'bun run build'` (or 3 timed runs, median, when hyperfine is absent).
3. **Server & data** — timed requests (`curl -w '%{time_starttransfer} %{time_total}'`) against the local production serve, per key endpoint; query counts per request from logs to catch N+1s; request logs or Server-Timing headers to expose waterfalls.
4. **Fonts** — per font file: bytes, glyph count, variable axes and ranges, OpenType features, hinting (fontTools: `ttx -l`, or `fontTools.ttLib` in a `python3 -c`). Per key route: font bytes transferred and every font `preload` (`./net-capture.mjs`). Then collect what the site uses, per step 2 of "Subsetting fonts without changing rendering" in `~/.claude/docs/performance-reference.md`. A file carrying characters, axes or features the site never uses, or a preload on a route with no first-viewport use, is a measured finding: its number is the file's bytes against the used set, and its direction is that procedure (preloaded core file, `unicode-range` extended file, pixel diffs before and after, a person approves any visible change). If the repo has a subset script, run its `--check`; when CI does not run it, that is a LOW finding.
5. **Hot paths (code-level)** — CPU profile the heaviest flow (`node --cpu-prof` / bun's inspector / React Profiler for render counts), or micro-benchmark a suspect function with `hyperfine` or the test runner's bench support.

### Phase 2 — Hypothesis sweep (static, generates no findings)

Now read source for suspect patterns, each recorded as a hypothesis **with the measurement that would confirm it**: sequential `await`s on independent work → time the flow before/after in a scratch branch, or profile the waterfall; N+1-shaped data access → query count per request; heavyweight imports in client components → analyzer composition; missing `dynamic()` splits → per-route first-load JS; sync I/O or allocation in loops → micro-benchmark; unmemoized components in hot trees → React Profiler render counts. Cross-check against `rules/performance.md` for the patterns Darkroom already bans. When the project has `tldr`, use the call graph to target the sweep — high fan-in hubs from `tldr calls`/`tldr arch` are the hot-path candidates worth profiling first — instead of grepping blind.

### Phase 3 — Confirm or discard

Run the confirming measurement for every hypothesis:

- **Confirmed with a number** → finding, graded below.
- **Measured and fine** → Considered & Rejected, with the number (this is the valuable half — it stops the next audit re-measuring it).
- **Couldn't be measured** → Unmeasured candidates appendix.

### Severity — two anchors, both empirical

**Budgets** (for surfaces with a named limit). Budget sources in priority order: a budget file already in the repo (`lighthouserc`, `budgets.json`, perf config) → the budgets table in `~/.claude/docs/performance-reference.md` (Darkroom installs; summary in `rules/performance.md`) → these defaults: LCP ≤ 2.5s, INP ≤ 200ms, CLS ≤ 0.1 (CWV "good"), first-load JS ≤ 150KB gzipped per route. State which source each grade used.

**Leverage** (for measured costs with no named budget): measured cost per hit × how often the path is hit. A 300ms serial waterfall on every page load outranks a 2s cold start in a weekly script.

- **HIGH** — a user-facing budget violated on a high-traffic path, or leverage in the same range (hundreds of ms × every-interaction frequency).
- **MEDIUM** — budget violated on a secondary path; internal budgets (build, CI, test wall-time) materially regressed; moderate leverage.
- **LOW** — within budget but measurably wasteful; low-frequency paths.

### Output

Shared Contract report at `docs/audits/performance-audit-YYYY-MM-DD.md`, with mode-specific mechanics: the summary-table status column reads **measured** (there is no PLAUSIBLE); every finding row carries its number, the command that produced it, and its anchor (budget source or leverage math); two extra sections — **Measurement Log** (every command run, median, spread, environment) and **Unmeasured candidates**. Findings hand off to `/fix` (client-runtime fixes) or the `implementer` agent (structural fixes); this mode never applies fixes itself. **Boundary:** animation frame-rate and jank findings belong to Motion mode's performance category, not here — note them and move on.
