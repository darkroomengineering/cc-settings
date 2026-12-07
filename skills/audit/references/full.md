## Mode: Full

Run every vertical that applies to this repo in one pass and ship one merged report. Use it when
the ask is "audit everything" or names two or more verticals ("performance, code quality, and
security"). Full mode is a coordinator: each selected mode keeps its own section's rules
(Performance's evidence rule, Threat-Model's attacker calibration, Motion's plan format), and all
of them ride the Shared Contract.

A named vertical maps to a mode: code quality, maintainability, dead code, or correctness →
Codebase; security, vulnerabilities, or attack surface → Threat-Model; speed, bundle, or slowness →
Performance; test quality → Tests; state machines or impossible states → State; documentation → Docs; animation → Motion; search or
discoverability → SEO; platform guidelines, native look, or Liquid Glass, Fluent, or Material conformance → Platform. When the user names verticals, run exactly those. When they say "all" or
"everything", select from the signals below.

### Phase 0 — Map once, select modes, ask once

1. **Build one shared map** that every reader receives: entry points, modules, stack and
   framework, dependency manifest, CI, docs surface, and what is runnable (build, dev server,
   test suite, benchmarks). Readers start from it instead of re-mapping the repo.
2. **Select modes from evidence in the map:**

   | Mode | Selected when |
   |---|---|
   | Codebase | Always |
   | Threat-Model | Always; every repo has a delivery pipeline and dependencies |
   | Debt | Always; it is a grep and runs in the coordinator |
   | Performance | Something can be measured (a build, a server, a benchmark, a CLI to time). Otherwise skipped with the reason; never a speculative section |
   | Tests | A test suite exists |
| State | The repo holds UI or workflow state: components, hooks, stores, reducers, or lifecycle columns |
   | Docs | Docs exist beyond a README |
   | SEO | The repo is a public website (routes with metadata, sitemap, robots, marketing pages) |
   | Platform | The repo is a native app (Swift UI code, WinUI XAML, or Jetpack Compose) |
   | Motion | An animation library is a dependency (`gsap`, `motion`, `framer-motion`, `lenis`, `react-spring`) or CSS animation is substantial |
   | Process | Only on request; walking journeys is the most expensive mode. List it as available |

3. **Ask once, before fan-out,** in one AskUserQuestion round: confirm the mode list (recommended
   set first), then Threat-Model's load-bearing questions (deployment model, internet exposure,
   auth scheme, data sensitivity) and a Performance target (URL or budget) when the map cannot
   answer them. This round replaces each mode's own pause; no reader asks again mid-run. When the
   user already answered in the request or said not to ask, state the assumptions and proceed.

### Phase 1 — Fan out

Launch one read-only reader per selected mode in a single message so they run concurrently. In
Claude use the Agent tool: `security-reviewer` for Threat-Model, a reader with Bash for Performance
(it must measure), and `explore` or a general-purpose reader for the rest. In standalone Codex use
`spawn_agent` per mode under the host branch above. Each reader receives:

- the shared map and the user's Phase 0 answers;
- the path and heading of its mode section in `../SKILL.md`, which it reads and follows;
- the instruction to return findings in the Shared Contract format with its mode prefix
  (`C` Codebase, `P` Performance, `T` Threat-Model, `X` Tests, `F` State, `D` Docs, `S` SEO, `M` Motion, `N` Platform,
  `R` Process), and to write no files.

The coordinator writes the only report. On a large repo the Codebase reader may split by module;
keep the whole run under the workflow size guideline (medium: fewer than 10 agents) unless the user
raised it. In Claude, `/effort ultracode` or a dynamic workflow makes the run resumable.

### Phase 2 — Merge and rank

1. **Deduplicate across modes.** When two modes report the same location and root cause (an
   unvalidated endpoint that is also the slow one), keep one finding that lists both IDs and both
   lenses, at the higher severity.
2. **Rank on one scale.** Severity first, CONFIRMED before PLAUSIBLE at equal severity, then
   security and data-loss findings before the rest.
3. **Run the cross-model and team-knowledge passes** (`./audit-contract.md`) once, on the
   merged list.

### Output

Write `docs/audits/full-audit-YYYY-MM-DD.md`:

1. Coverage table: every mode as ran, skipped (with the reason), or available on request, with
   finding counts per mode. A reader that failed or returned nothing is reported as failed, never
   as clean.
2. Merged summary table (ID | mode | severity | area | issue | file:line | status) in global
   priority order.
3. The first 10 to act on, each naming its executor: `deslopper`, `implementer`, `/fix`, or a
   security fix through `security-reviewer`.
4. One section per mode in that mode's own structure (maps, findings, Motion's plans,
   Threat-Model's diagram and mitigations, the Debt ledger).
5. Design tensions, open questions, and considered-and-rejected, merged across modes.

Chat reply: the coverage line, counts by severity, the top 5 findings, and the report path.
