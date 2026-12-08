# cc-settings manual

> **Audience:** people doing daily work with Darkroom's Claude Code, Codex, or Antigravity setup
> **Purpose:** choose the right workflow from the outcome you want
> **Status:** canonical task-oriented manual

You do not need to memorize commands. Describe the outcome and let the host choose. Pin a shared
skill as `/skill-name` in Claude Code and Antigravity, or `$skill-name` in standalone Codex
when you need an exact workflow.

## Contents

- [Start here](#start-here)
- [Build and change code](#build-and-change-code)
- [Understand, plan, and decide](#understand-plan-and-decide)
- [Review, proof, and diagnosis](#review-proof-and-diagnosis)
- [Coordinate and preserve work](#coordinate-and-preserve-work)
- [Maintain cc-settings and team knowledge](#maintain-cc-settings-and-team-knowledge)
- [Automatic guardrails](#automatic-guardrails)
- [Inspect and troubleshoot](#inspect-and-troubleshoot)
- [Reference routes](#reference-routes)

New users should follow [installation](./docs/install.md) and then
[your first session](./docs/first-session.md). Maintainers should start from the
[documentation index](./docs/README.md#maintain-cc-settings).

## Start here

Open Claude Code, Codex, or Antigravity in a project and say the outcome:

| You say | What happens |
|---|---|
| "fix the login redirect" | The `fix` workflow finds the cause, reproduces it, lands a narrow fix, and verifies it. |
| "add a dashboard with stats" | The `build` workflow checks feasibility, plans, implements, tests, and reviews. |
| "where does auth happen?" | The `explore` agent maps the code read-only with file and line evidence. |
| "review my changes" | The cc-settings `dr-review` workflow reads the current diff and returns findings. |
| "is this review-ready?" | `proof-of-work` runs the real type, test, lint, and relevant visual gates. |
| "poke holes in this" | `poke-holes` asks independent agents to find, disprove, and judge issues. |
| "first pass on this client repo" | `triage` returns ranked findings and stays read-only on external repositories. |
| "audit the whole codebase" | `audit` performs a deep repository-wide review and reports evidence. |
| "full audit: performance, security, all of it" | `audit` runs every applicable mode in parallel and merges one ranked report. |
| "save this for tomorrow" | `handoff` records the session so another session can continue it. |

Several of these workflows inspect code, but they answer different questions:

- `dr-review` asks whether this diff introduced a problem.
- `proof-of-work` asks whether machine-verifiable gates pass.
- `poke-holes` asks whether independent agents can disprove a specific claim.
- `triage` asks what is visibly risky in an unfamiliar repository.
- `audit` asks what is wrong across a repository, system, or documented journey.

Claude skills that use a forked context normally work in the background and return through a task
notification. You can keep using the main conversation. Codex uses its native agent surfaces, so
the interface may differ even when the outcome contract is the same. See the
[host parity guide](./docs/claude-vs-codex.md).

Claude's native `/code-review` reviews a diff without the Darkroom checklist. Use `/dr-review` when
you need that exact workflow.

## Build and change code

### Fix a bug

Say: "fix the login redirect", "this is broken", or "debug this error".

`fix` uses a cause-first path: investigate, reproduce with a regression test, implement the
smallest related change, run the build, and review the result. It does not refactor adjacent code.

### Build a feature

Say: "build a user dashboard" or "add coupon validation".

`build` begins with a GO/NO-GO research gate. A viable feature moves through plan, scaffold,
implementation, test, and review. A missing product decision returns to you before the code chooses
for you.

### Create one known unit

- Say "create a Button component" for `component`.
- Say "start a Darkroom project" for `dr-init`, which asks you to choose satus or novus when the
  request does not already decide.

These workflows inspect `package.json` and visible imports. Profile files document stack intent;
there is no supported `settings.json` switch that activates a profile. See
[profiles](./docs/profiles.md).

### Land

Say "ship it", "create a PR", or "land this PR", or type `/land`. Claude Code's own `/ship` is a separate command that never merges. The `land` workflow runs type checking, build,
one configured full test suite, lint, relevant web checks, review, and then the requested GitHub
operation. A real test failure cannot fall through to a narrower runner.

Shipping changes remote state. The workflow respects host permission prompts and the repository's
publication policy. External or agency repositories remain report-only unless the user explicitly
owns that action under the team rules.

## Understand, plan, and decide

### Explore the codebase

Say "how does auth work?", "where is routing?", or "zoom out". The `explore` agent stays read-only and
returns file locations, callers, and architecture with evidence.

For call graphs, imports, or blast radius, Claude uses the installed TLDR MCP server. Standalone
Codex falls back to `rg` and native code navigation.

### Align domain language

Say "create our glossary" or "record this decision as an ADR". `context-doc` interviews for the
real domain terms, then writes `CONTEXT.md` and architecture decision records.

### Turn a client scope into tickets

Say "write the user stories" or "break this scope into tickets". `stories` writes the scope and
user stories docs, then stops until the client approves the stories. A later run writes the
implementation review, the tickets, the kickoff and the QA checklist. `/build` drafts each
ticket's closing comment, and `/dr-review` flags thin tickets.

## Review, proof, and diagnosis

### Review a diff

Say "review my changes". The cc-settings `dr-review` skill returns only behavior or risk findings that
matter under the Darkroom review rules. Formatting and naming taste are not findings.

### Prove the work is green

Say "prove this is review-ready". `proof-of-work` runs the repository's actual commands and reports
their actual output. It does not fabricate a gate that could not run.

### Verify a claim adversarially

Say "double check this", "are you sure?", or "poke holes in this". `poke-holes` gives separate agents
competing incentives: find an issue, disprove it, and judge the remaining evidence.

### Triage an unfamiliar repository

`triage` inspects the current checkout and returns at most 15 ranked findings. On an external
repository it never checks out, pulls, fetches, commits, pushes, or opens a PR. Use `audit codebase`
when the first pass shows that depth is warranted.

### Audit a whole repository

`audit` has twelve modes. It writes its full report under `<repo>/docs/audits/`.
Filing a GitHub issue is a separate, optional action.

- **Full:** "full audit" or "audit everything" runs every mode that applies to the repository in
  parallel (always codebase, threat model, and debt; performance, tests, docs, SEO, and motion when
  the repository has something for them) and merges the results into one ranked report. Naming two
  or more areas, such as "performance, code quality, and security", runs exactly those.
- **Codebase:** asks whether the code should exist and whether it does what it promises.
- **Docs:** checks current documentation against the implementation and human reading order.
- **Process:** walks documented journeys and maps the real state machine and dead ends.
- **Performance:** reports only measured findings and names the budget or leverage behind severity.
- **Tests:** finds tests that cost maintenance without guarding behavior.
- **State:** "find all the implicit state machines" maps each lifecycle spread across flags, proves which impossible states are reachable, and offers to convert or ticket each one.
- **Threat model:** maps trust boundaries, attacker capabilities, abuse paths, and mitigations.
- **Motion:** reviews animation leverage, interruption, performance, and accessibility.
- **SEO:** reviews search and answer-engine discoverability.
- **Platform:** checks a native iOS, macOS, Windows, or Android app against the platform's design guidelines and the app's written character budget.
- **Debt:** collects `SHORTCUT:` markers into a ledger, with missing upgrade triggers first.

The substantive modes use stable finding IDs, concrete failure scenarios, and a disproof pass.

## Coordinate and preserve work

### Orchestrate a broad task

Say "coordinate this", "split this across agents", or "this is a long-running task".
`orchestrate` builds a dependency graph, delegates independent work, serializes conflicting
writers, tracks progress, integrates, and verifies. The user's review bandwidth remains the limit;
more agents are not useful when the work cannot be reviewed coherently.

### Save a checkpoint or handoff

Commit for a reversible mid-task snapshot (Claude Code's built-in `/rewind` also rolls back
conversation and file edits). Use `handoff` to transfer decisions, files,
failures, and next actions to another session. The canonical lifecycle is:

| Context use | Action |
|---|---|
| Below ~120K tokens | Work normally |
| ~120-150K | Commit finished work; compact or prepare a handoff |
| ~150-200K | Stop expanding scope and run `handoff` |
| 200K+ | Run `handoff` immediately — past 200K input every request bills at the long-context premium |

### Restrict edit scope

`freeze` enforces one edit directory in Claude Code. Standalone Codex cannot enforce the hook, so
file ownership there is only a convention and the skill reports that limitation.

### Review several agents at once

`review-batch` gathers real diffs and re-entry cards so several completed tasks can be reviewed in
one sitting without trusting prose-only summaries.

## Maintain cc-settings and team knowledge

### Update or synchronize cc-settings

Say "update cc-settings" for `cc` update mode. It validates the installed source, shows the change,
and refreshes the selected product. Maintainers can say "sync with Claude Code upstream" for the
separate repository-maintenance mode.

### Move a project's CLAUDE.md into AGENTS.md

Since Claude Code 2.1.277 a project with no `CLAUDE.md` gets its `AGENTS.md` read as project
instructions, and Codex, Antigravity, and Cursor already read that file. When a project still has a `CLAUDE.md`,
the session banner says so; say "migrate to agents.md" for `cc` migrate mode, which shows a rename
or merge plan, applies it after approval, and tells you how to verify the native read.

The installer's macOS auto-update option, schedule, trust boundary, disable command, and rollback
behavior live in [installation](./docs/install.md) and [security](./SECURITY.md).

### Create or improve a skill

Run `bun run new-skill <name>`, then follow [skill authoring](./docs/skill-authoring.md). Register the
new name in `ACTIVE_SKILLS` in `src/lib/managed-skills.ts`; `MANAGED_SKILLS` is a derived wipe set,
not the authoring registry.

Use `harvest` to turn measured, repeated behavior into a reviewed artifact. Use `autoresearch` to
optimize a skill prompt through a controlled Claude loop. `autoresearch` is unsupported in
standalone Codex until that host has an equivalent measured harness.

### Share a team learning

Say "share this gotcha with the team". `share-learning` checks for a duplicate, shows the proposed
note, asks before posting, and returns the GitHub link. It requires the `gh` CLI, authenticated
access, and permission to read and write the team-knowledge repository. Personal preferences and
local project state stay in local memory. See [knowledge](./docs/knowledge-system.md).

## Automatic guardrails

No skill name is required for these behaviors:

- Stop after two failed attempts and offer a different approach.
- Keep bug fixes inside the direct blast radius.
- Name a specific cause before committing a fix.
- Treat a failing assertion as a regression unless a new requirement explicitly changes it.
- Verify each fix before stacking another one.
- Re-read the plan, active files, and diff after compaction.
- Keep external repositories read-only unless the team policy authorizes action.
- Never fabricate builds, tests, screenshots, performance numbers, or savings.
- Keep AI fingerprints out of commits and public text.

Lifecycle hooks run around session and tool events. See the [hook reference](./docs/hooks-reference.md)
for Claude Code and Codex, and [Antigravity hook coverage](./docs/antigravity.md#hook-coverage) for
Antigravity.

## Inspect and troubleshoot

Claude users can inspect installed user-scope behavior from any directory:

```bash
bun ~/.claude/src/scripts/whats-on.ts
```

This reports what is installed and shaping Claude user scope. It is not an invocation history and
does not fully resolve project or managed-policy overrides. In Codex, `/status` opens tabs for
live usage, rate limits, and confirmed permissions for the active chat. Use `/hooks` for
plugin-hook trust and the bundled MCP status line guide for provider layouts, badges, and
plain-text fallback. In Claude Code, native
`/skill-doctor` shows which loaded skills went unused and their context cost, and
`/doctor prompt-audit` flags CLAUDE.md, skill, agent, and command text written
for older models.

For install health, run `bash setup.sh --target=<target> --status` from a checkout, or
`npx darkroom-settings --status` from anywhere. For hook-integrity
warnings, run `bun ~/.claude/src/scripts/audit-hooks.ts`. Follow
[troubleshooting](./docs/troubleshooting.md) before refreshing trust or rolling back.

## Reference routes

- [All 24 skills, effects, approvals, output, prerequisites, and host behavior](./docs/skills.md)
- [Installation flags, tiers, paths, side effects, rollback, and uninstall](./docs/install.md)
- [Claude Code and Codex parity](./docs/claude-vs-codex.md)
- [Antigravity installation, skill invocation, and hook coverage](./docs/antigravity.md)
- [Models, effort, advisor, and quota policy](./docs/agent-models.md)
- [Settings and merge behavior](./docs/settings-reference.md)
- [Skill authoring](./docs/skill-authoring.md)
- [Complete documentation index](./docs/README.md)
- [Release history](./CHANGELOG.md)
